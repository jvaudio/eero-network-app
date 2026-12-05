import { readFile } from "node:fs/promises";

import type { Backend } from "../core/backend";
import type { EngineOptions } from "../core/engine";
import { createHostProviderPairing } from "./provider-pairing";

type ProviderOptions = Pick<EngineOptions, "siteProviderInventory" | "siteProviderSidecar">;

type HostOptions = {
  backend: Backend;
  mode: "live" | "demo" | "fake";
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
};

const credentialPrefix = "EERO_UNIFI_KEY_";
const fixtureOrigin = "https://unifi.example.test";
const fixtureSite = "99000000-0000-4000-8000-000000000001";
const fixtureGateway = "99000000-0000-4000-8000-000000000002";
const fixtureSwitch = "99000000-0000-4000-8000-000000000003";
const fixtureClient = "99000000-0000-4000-8000-000000000004";
const sites = "/proxy/network/integration/v1/sites";

const demoConfig = {
  connections: [{ id: "demo-unifi", origin: fixtureOrigin, credentialRef: "DEMO" }],
  pairs: [{
    accountId: "K4M9QZ", networkId: "6092118", connectionId: "demo-unifi",
    siteId: fixtureSite, upstreamDeviceId: fixtureGateway,
  }],
};

const mockUniFi: typeof fetch = async (input, init) => {
  init?.signal?.throwIfAborted();
  const url = new URL(String(input));
  if (url.origin !== fixtureOrigin || init?.method !== "GET") return new Response(null, { status: 404 });
  let data: Record<string, unknown>[];
  switch (url.pathname) {
    case sites:
      data = [{ id: fixtureSite }];
      break;
    case `${sites}/${fixtureSite}/devices`:
      data = [
        { id: fixtureGateway, name: "Demo gateway", model: "Cloud Gateway", state: "ONLINE" },
        { id: fixtureSwitch, name: "Demo switch", model: "USW", state: "ONLINE", features: ["switching"], interfaces: ["ports"] },
      ];
      break;
    case `${sites}/${fixtureSite}/clients`:
      data = [{ id: fixtureClient, name: "Demo laptop", type: "WIRED" }];
      break;
    default:
      return new Response(null, { status: 404 });
  }
  return Response.json({ data, offset: 0, limit: 25, count: data.length, totalCount: data.length });
};

/** Resolve explicit provider configuration inside Electron main or its CLI host. */
export async function configureProviderHost({ backend, mode, env, fetch }: HostOptions): Promise<ProviderOptions> {
  if (mode === "demo" && env.EERO_UNIFI_DEMO === "1") {
    const { readInventory, sidecar } = createHostProviderPairing({
      backend, config: demoConfig, loadCredential: async () => "synthetic-demo-key", fetch: fetch ?? mockUniFi,
    });
    return { siteProviderInventory: readInventory, siteProviderSidecar: sidecar };
  }

  if (mode !== "live" || !env.EERO_UNIFI_PAIRING_FILE) return {};

  const credentials = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(credentialPrefix)) continue;
    if (value) credentials.set(key.slice(credentialPrefix.length), value);
    delete env[key];
  }
  try {
    const config: unknown = JSON.parse(await readFile(env.EERO_UNIFI_PAIRING_FILE, "utf8"));
    const { readInventory, sidecar } = createHostProviderPairing({
      backend, config, fetch: fetch ?? globalThis.fetch,
      loadCredential: async (reference) => credentials.get(reference) ?? null,
    });
    return { siteProviderInventory: readInventory, siteProviderSidecar: sidecar };
  } catch {
    // A malformed opt-in config must not block the existing eero app or echo any of its contents.
    console.warn("UniFi pairing configuration could not be loaded.");
    return {};
  }
}

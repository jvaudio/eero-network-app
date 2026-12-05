import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createFakeEero } from "../../test/fake-eero/server";
import type { SecretStore } from "../core/backend";
import { createDemoBackend } from "../core/demo";
import { createEeroBackend } from "../core/eero/backend";
import { createEngine } from "../core/engine";
import { configureProviderHost } from "./provider-host";

const demoSite = "6092118";
const bridge = "100001";
const localSite = "99000000-0000-4000-8000-000000000001";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function liveFixture(fetch: typeof globalThis.fetch, giveCredential = true) {
  const fake = createFakeEero();
  fake.state.networks.get(bridge)!.network.connection = { mode: "bridged" };
  const token = fake.signIn();
  const secrets: SecretStore = { load: async () => token, save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
  const backend = createEeroBackend({ origin: fake.origin, fetch: fake.fetch, secrets });
  const dir = await mkdtemp(join(tmpdir(), "eero-pairing-"));
  dirs.push(dir);
  const configFile = join(dir, "pairings.json");
  await writeFile(configFile, JSON.stringify({
    connections: [{ id: "fixture-console", origin: "https://console.example.test", credentialRef: "LAB" }],
    pairs: [{ accountId: "FAKE0LOG01", networkId: bridge, connectionId: "fixture-console", siteId: localSite }],
  }));
  const env = { EERO_UNIFI_PAIRING_FILE: configFile, EERO_UNIFI_KEY_LAB: giveCredential ? "fixture-header-key" : undefined };
  const options = await configureProviderHost({ backend, mode: "live", env, fetch });
  return { fake, engine: createEngine({ backend, ...options }), env };
}

describe("the normal site inventory command", () => {
  it("uses only fixture transports in the opt-in demo and exercises the site health command", async () => {
    const backend = createDemoBackend();
    const fixture = await configureProviderHost({ backend, mode: "demo", env: { EERO_UNIFI_DEMO: "1" } });
    const engine = createEngine({ backend, ...fixture });
    expect(engine.commands()).toContainEqual(expect.objectContaining({ id: "ops.site.inventory", effect: "query" }));
    expect(await engine.execute("ops.site.get", { siteId: demoSite })).toMatchObject({
      ok: true, result: { canReadInventory: true, site: { upstream: { provider: "unifi", health: "healthy" } } },
    });
    expect(await engine.execute("ops.site.inventory", { siteId: demoSite })).toMatchObject({
      ok: true, result: { state: "available", snapshot: {
        eero: { network: { value: { mode: "bridged" } } },
        unifi: { devices: { state: "available", value: expect.arrayContaining([
          expect.objectContaining({ name: "Demo switch", features: ["switching"], interfaces: ["ports"] }),
        ]) }, clients: { state: "available" } },
        upstream: { state: "operator_configured" },
      } },
    });
    expect(await engine.execute("ops.site.inventory", { siteId: "unauthorized" }))
      .toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(await engine.execute("ops.site.inventory", { siteId: demoSite, origin: "https://wrong.example.test" }))
      .toMatchObject({ ok: false, error: { code: "bad_params" } });
  });

  it("requires opt-in and ignores live pairing paths in demo or fake mode", async () => {
    const backend = createDemoBackend();
    const env = { EERO_UNIFI_PAIRING_FILE: "/unread-provider-config", EERO_UNIFI_KEY_LAB: "test" };
    for (const mode of ["demo", "fake"] as const) {
      expect(await configureProviderHost({ backend, mode, env })).toEqual({});
    }
    const engine = createEngine({ backend });
    expect(await engine.execute("ops.site.inventory", { siteId: demoSite }))
      .toEqual({ ok: true, result: { state: "unavailable" } });
    expect(env.EERO_UNIFI_KEY_LAB).toBe("test");
  });

  it("leaves eero data available when the configured host key is unavailable", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { engine, env } = await liveFixture(fetch, false);
    const result = await engine.execute("ops.site.inventory", { siteId: bridge });
    expect(result).toMatchObject({
      ok: true, result: { state: "available", snapshot: {
        eero: { network: { state: "available" } },
        unifi: { devices: { state: "unavailable", reason: "missing_credentials" } },
      } },
    });
    expect(env).not.toHaveProperty("EERO_UNIFI_KEY_LAB");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels the active inventory command when the actual OPS membership is revoked", async () => {
    let started!: () => void;
    const active = new Promise<void>(resolve => { started = resolve; });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      started();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    const { engine, fake, env } = await liveFixture(fetch);
    expect(env).not.toHaveProperty("EERO_UNIFI_KEY_LAB");
    const inventory = engine.execute("ops.site.inventory", { siteId: bridge });
    await active;
    expect(fake.log.filter(({ path }) => path === "/2.2/account")).toHaveLength(1);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("x-api-key")).toBe("fixture-header-key");

    const { networks } = fake.state.account;
    networks!.data = networks!.data!.filter(ref => !ref.url?.endsWith(bridge));
    expect(await engine.execute("ops.site.get", { siteId: bridge }))
      .toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(await inventory).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fake.writes).toHaveLength(0);
  });
});

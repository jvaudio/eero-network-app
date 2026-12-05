import { describe, expect, it, vi } from "vitest";

import { createDemoBackend } from "../demo";
import { BackendError } from "../errors";
import { createMixedProviderReader } from "./mixedSite";
import { createUniFiReader } from "./unifi";

const bridge = "6092118";
const router = "4821907";
const site = "12345678-1234-1234-1234-123456789abc";
const secondSite = "87654321-4321-4321-4321-cba987654321";
const gateway = "11111111-2222-3333-4444-555555555555";
const client = "11111111-2222-3333-4444-666666666666";
const prefix = "/proxy/network/integration/v1/sites";
const time = Date.parse("2026-11-12T22:41:00Z");

function page(data: unknown[]) {
  return Response.json({ data, offset: 0, limit: 25, count: data.length, totalCount: data.length });
}

function fixture() {
  const backend = createDemoBackend({ clock: () => time });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case prefix:
        return page([{ id: site }, { id: secondSite }]);
      case `${prefix}/${site}/devices`:
      case `${prefix}/${secondSite}/devices`:
        return page([{
          id: gateway, name: "Lab router", model: "Gateway", state: "ONLINE", firmwareVersion: "1.2.3",
          macAddress: "02:00:00:00:00:00", ipAddress: "192.0.2.10", features: ["switching"], interfaces: ["ports"],
        }]);
      case `${prefix}/${site}/clients`:
        return page([{ id: client, name: "Lab client", type: "VPN", connectedAt: "2026-11-12T21:00:00Z" }]);
      case `${prefix}/${secondSite}/clients`:
        return page([{ id: client, name: "Other lab client", type: "WIRED" }]);
      default:
        throw new Error("Unexpected fixture request");
    }
  });
  const unifi = createUniFiReader({
    origin: "https://console.example.test",
    readKey: async () => "demo-unifi-key",
    fetch,
  });
  const binding = { ...unifi, connectionId: "example-connection", siteId: site, upstreamDeviceId: gateway };
  const findBinding = vi.fn(async (_accountId: string, networkId: string) => networkId === bridge ? binding : null);
  const read = createMixedProviderReader({ backend, findBinding, now: () => time });
  return { backend, binding, fetch, findBinding, read };
}

describe("mixed provider pilot", () => {
  it("keeps a bridged eero mesh and an explicitly bound UniFi gateway in separate scoped feeds", async () => {
    const { backend, fetch, findBinding, read } = fixture();
    const snapshot = await read(bridge);
    const account = await backend.account.get();

    expect(findBinding).toHaveBeenCalledWith(account.id, bridge);
    expect(snapshot.eero.network).toMatchObject({
      scope: { provider: "eero", networkId: bridge },
      requestedAt: new Date(time).toISOString(),
      readCompletedAt: new Date(time).toISOString(),
      state: "available",
      value: { mode: "bridged", status: "online" },
    });
    expect(snapshot.eero.nodes).toMatchObject({
      state: "available",
      value: expect.arrayContaining([expect.objectContaining({ role: "mesh_gateway" })]),
    });
    const unifiScope = { provider: "unifi", connectionId: "example-connection", siteId: site };
    expect(snapshot.unifi).toMatchObject({
      state: "read",
      devices: { scope: unifiScope, state: "available", value: [{ id: gateway, status: "online", firmware: "1.2.3" }] },
      clients: {
        scope: unifiScope,
        state: "available",
        value: [{ id: client, connected: true, type: "VPN", connectedAt: "2026-11-12T21:00:00Z" }],
      },
    });
    expect(snapshot.upstream).toEqual({ state: "operator_configured", scope: unifiScope, deviceId: gateway });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("demo-unifi-key");
    expect(serialized).not.toContain("192.0.2.10");
    expect(serialized).not.toContain("02:00:00:00:00:00");
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      prefix, `${prefix}/${site}/devices`, `${prefix}/${site}/clients`,
    ]);
  });

  it("does not resolve a binding on a different router-mode eero site", async () => {
    const { fetch, findBinding, read } = fixture();
    await read(bridge);
    fetch.mockClear();
    findBinding.mockClear();

    expect(await read(router)).toMatchObject({
      eero: { network: { scope: { networkId: router }, value: { mode: "nat" } } },
      upstream: { state: "unknown" },
      unifi: { state: "not_read", reason: "not_bridged" },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(findBinding).not.toHaveBeenCalled();
  });

  it("never combines two authorized bindings even when their device and client IDs match", async () => {
    const { backend, binding, findBinding, read } = fixture();
    const get = backend.network.get.bind(backend.network);
    vi.spyOn(backend.network, "get").mockImplementation(async (networkId) => ({
      ...await get(networkId), connectionMode: "bridged",
    }));
    findBinding.mockImplementation(async (_accountId, networkId) => networkId === bridge
      ? binding
      : { ...binding, connectionId: "other-connection", siteId: secondSite });

    const [first, second] = await Promise.all([read(bridge), read(router)]);
    expect(first.unifi).toMatchObject({
      clients: { scope: { siteId: site, connectionId: binding.connectionId }, value: [{ id: client, name: "Lab client" }] },
    });
    expect(second.unifi).toMatchObject({
      clients: { scope: { siteId: secondSite, connectionId: "other-connection" }, value: [{ id: client, name: "Other lab client" }] },
    });
  });

  it("checks eero membership and network permission before reaching the UniFi binding", async () => {
    const { backend, fetch, findBinding, read } = fixture();
    const perms = vi.spyOn(backend.network, "permissions");
    await expect(read("unknown-network")).rejects.toMatchObject({ code: "access_denied" });
    expect(perms).not.toHaveBeenCalled();
    perms.mockResolvedValue({ role: null, can: {} });
    await expect(read(bridge)).rejects.toMatchObject({ code: "access_denied" });
    expect(findBinding).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps available eero feeds when an area denies read access or metadata is unavailable", async () => {
    const { backend, fetch, read } = fixture();
    const original = await backend.network.permissions(bridge);
    vi.spyOn(backend.network, "permissions").mockResolvedValue({
      ...original,
      can: { ...original.can, eeros: { read: false, create: false, update: false, delete: false } },
    });
    const eeros = vi.spyOn(backend.eero, "list");
    vi.spyOn(backend.network, "get").mockRejectedValue(new BackendError("network_error", "fixture network unavailable"));

    expect(await read(bridge)).toMatchObject({
      eero: {
        network: { state: "unavailable", reason: "unreachable" },
        nodes: { state: "unavailable", reason: "access_denied" },
        clients: { state: "available" },
      },
      unifi: { state: "not_read", reason: "mode_unknown" },
      upstream: { state: "unknown" },
    });
    expect(eeros).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps eero and the available UniFi feed when the gateway inventory is forbidden", async () => {
    const { fetch, read } = fixture();
    fetch.mockResolvedValueOnce(page([{ id: site }]))
      .mockResolvedValueOnce(new Response("opaque error", { status: 403 }))
      .mockResolvedValueOnce(page([]));
    expect(await read(bridge)).toMatchObject({
      eero: { nodes: { state: "available" } },
      unifi: {
        devices: { state: "unavailable", reason: "access_denied" },
        clients: { state: "available", value: [] },
      },
      upstream: { state: "unknown" },
    });
  });

  it("does not infer an upstream router for an unpaired bridge or missing device ID", async () => {
    const { binding, findBinding, fetch, read } = fixture();
    findBinding.mockResolvedValueOnce(null);
    expect(await read(bridge)).toMatchObject({
      unifi: { state: "not_read", reason: "not_paired" },
      upstream: { state: "unknown" },
    });
    expect(fetch).not.toHaveBeenCalled();

    findBinding.mockResolvedValueOnce({ ...binding, upstreamDeviceId: client });
    expect(await read(bridge)).toMatchObject({
      unifi: { devices: { state: "available" } },
      upstream: { state: "unknown" },
    });
  });

  it("drops a cancelled site read before calling any UniFi inventory endpoint", async () => {
    const { fetch, read } = fixture();
    const abort = new AbortController();
    fetch.mockImplementationOnce(async (_request, options) => {
      abort.abort();
      expect(options?.signal?.aborted).toBe(true);
      return page([{ id: site }]);
    });

    await expect(read(bridge, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch.mock.calls).toHaveLength(1);
  });
});

import { describe, expect, it, vi } from "vitest";

import { createDemoBackend } from "../core/demo";
import { createHostProviderPairing } from "./provider-pairing";

const accountId = "demo-account";
const networkId = "4821907";
const upstreamDeviceId = "22222222-3333-4444-5555-666666666666";
const siteId = "11111111-2222-3333-4444-555555555555";
const origin = "https://console.example.test";
const localSites = "/proxy/network/integration/v1/sites";
const config = {
  connections: [{ id: "local-console", origin, credentialRef: "host-key-ref" }],
  pairs: [{ accountId, networkId, connectionId: "local-console", siteId, upstreamDeviceId }],
};

function response(data: unknown[]) {
  return Response.json({ offset: 0, limit: 25, count: data.length, totalCount: data.length, data });
}

function setup() {
  const backend = createDemoBackend();
  const permissions = vi.spyOn(backend.network, "permissions");
  const networkList = vi.spyOn(backend.network, "list");
  const accountGet = vi.spyOn(backend.account, "get");
  const capabilities = vi.fn(async (id: string) => ({ networkId: id, mode: "bridged" as const }));
  const deviceList = vi.spyOn(backend.device, "list");
  const eeroList = vi.spyOn(backend.eero, "list");
  const controller = new AbortController();
  const scope = { accountId, networkId, signal: controller.signal };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(response([{ id: siteId }]))
    .mockResolvedValueOnce(response([{ id: upstreamDeviceId, name: "Lab gateway", model: "Gateway", state: "ONLINE" }]))
    .mockResolvedValueOnce(response([]));
  const loadCredential = vi.fn(async () => "synthetic-unifi-credential");
  const options = { backend: { ...backend, network: { ...backend.network, capabilities } }, config, fetch, loadCredential };
  const { readInventory: read, sidecar } = createHostProviderPairing(options);
  return { read, sidecar, options, scope, controller, permissions, networkList, accountGet, capabilities, deviceList, eeroList, fetch, loadCredential };
}

describe("host-owned provider pairing", () => {
  it("consumes the existing site scope and capability mode without polling membership or exposing credentials", async () => {
    const fixture = setup();
    const snapshot = await fixture.read(fixture.scope);
    expect(fixture.networkList).not.toHaveBeenCalled();
    expect(fixture.accountGet).not.toHaveBeenCalled();
    expect(fixture.permissions).toHaveBeenCalledWith(networkId);
    expect(fixture.capabilities).toHaveBeenCalledExactlyOnceWith(networkId);
    expect(fixture.deviceList).toHaveBeenCalledExactlyOnceWith(networkId);
    expect(fixture.eeroList).toHaveBeenCalledExactlyOnceWith(networkId);
    expect(fixture.loadCredential).toHaveBeenCalledExactlyOnceWith("host-key-ref");
    expect(fixture.fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      localSites, `${localSites}/${siteId}/devices`, `${localSites}/${siteId}/clients`,
    ]);
    expect(snapshot).toMatchObject({
      eero: { network: { value: { mode: "bridged" } } },
      upstream: { state: "operator_configured", deviceId: upstreamDeviceId },
    });
    const result = JSON.stringify(snapshot);
    for (const secret of [accountId, origin, "host-key-ref", "synthetic-unifi-credential"]) {
      expect(result).not.toContain(secret);
    }
  });

  it("uses the eero permission read before accessing capabilities, inventory or credentials", async () => {
    const fixture = setup();
    fixture.permissions.mockResolvedValueOnce({ role: null, can: {} });
    await expect(fixture.read(fixture.scope)).rejects.toMatchObject({ code: "access_denied" });
    expect(fixture.capabilities).not.toHaveBeenCalled();
    expect(fixture.deviceList).not.toHaveBeenCalled();
    expect(fixture.eeroList).not.toHaveBeenCalled();
    expect(fixture.loadCredential).not.toHaveBeenCalled();
  });

  it("retains eero data without reading UniFi when capability evidence is from another site", async () => {
    const fixture = setup();
    fixture.capabilities.mockResolvedValueOnce({ networkId: "another-network", mode: "bridged" });
    expect(await fixture.read(fixture.scope)).toMatchObject({
      eero: { network: { state: "available", value: { mode: null } } },
      unifi: { state: "not_read", reason: "mode_unknown" },
      upstream: { state: "unknown" },
    });
    expect(fixture.loadCredential).not.toHaveBeenCalled();
  });

  it("will not reuse a pairing from another eero account", async () => {
    const fixture = setup();
    expect(await fixture.read({ ...fixture.scope, accountId: "another-account" })).toMatchObject({
      unifi: { state: "not_read", reason: "not_paired" },
      upstream: { state: "unknown" },
    });
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(fixture.loadCredential).not.toHaveBeenCalled();
  });

  it("propagates site revocation to the in-flight provider request", async () => {
    const fixture = setup();
    fixture.fetch.mockReset().mockImplementationOnce(async (_input, init) => {
      fixture.controller.abort();
      expect(init?.signal?.aborted).toBe(true);
      return response([{ id: siteId }]);
    });
    await expect(fixture.read(fixture.scope)).rejects.toMatchObject({ name: "AbortError" });
    expect(fixture.fetch).toHaveBeenCalledTimes(1);
    expect(fixture.networkList).not.toHaveBeenCalled();
  });

  it("rejects ambiguous or invalid static configuration before resolving a secret", () => {
    const { options, fetch, loadCredential } = setup();
    expect(() => createHostProviderPairing({ ...options, config: { ...config, pairs: [...config.pairs, ...config.pairs] } }))
      .toThrow("Duplicate UniFi pairing");
    expect(() => createHostProviderPairing({ ...options, config: { ...config, connections: [] } }))
      .toThrow("unknown connection");
    expect(() => createHostProviderPairing({ ...options, config: {
      ...config, connections: [{ ...config.connections[0], key: "synthetic-secret" }],
    } })).toThrow("Invalid UniFi pairing configuration.");
    expect(fetch).not.toHaveBeenCalled();
    expect(loadCredential).not.toHaveBeenCalled();
  });

  it("reads only the paired upstream device for the OPS sidecar, with no extra eero read", async () => {
    const fixture = setup();
    const scope = { accountId, siteId: networkId, connectionMode: "bridged" as const };
    await expect(fixture.sidecar.read(scope, fixture.scope.signal))
      .resolves.toEqual({ health: "healthy", observedAt: null });
    expect(fixture.fetch.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual([localSites, `${localSites}/${siteId}/devices`]);
    expect(fixture.networkList).not.toHaveBeenCalled();
    expect(fixture.permissions).not.toHaveBeenCalled();
    expect(fixture.capabilities).not.toHaveBeenCalled();

    await expect(fixture.sidecar.read({ ...scope, accountId: "another-account" }, fixture.scope.signal))
      .resolves.toBeNull();
    expect(fixture.loadCredential).toHaveBeenCalledTimes(1);
  });
});

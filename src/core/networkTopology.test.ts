import { describe, expect, it } from "vitest";

import { createFixtures } from "./demo/fixtures";
import { applyScenario } from "./demo/scenario";
import type { Device, Eero, Network, Profile, UsageBreakdown } from "./model";
import { buildNetworkTopology } from "./networkTopology";

const now = Date.parse("2026-12-01T12:00:00Z");
const fixture = createFixtures(now).networks[0]!;
const networkId = "demo/first";
const build = (input: Omit<Parameters<typeof buildNetworkTopology>[0], "networkId">) =>
  buildNetworkTopology({ ...input, networkId });
const key = (kind: string, entity: string, scope = networkId) =>
  `${encodeURIComponent(scope)}/${kind}/${encodeURIComponent(entity)}`;

function eero(id: string, overrides: Partial<Eero> = {}): Eero {
  return {
    ...fixture.eeros[0]!,
    id,
    location: id,
    upstream: null,
    hop: null,
    mac: null,
    isGateway: false,
    clients: { total: null, wired: null, wireless: null },
    ...overrides,
  };
}

function client(id: string, overrides: Partial<Device> = {}): Device {
  return {
    ...fixture.devices[0]!,
    id,
    name: id,
    mac: id.match(/.{2}/g)!.join(":"),
    connected: true,
    eeroId: null,
    band: "5",
    wiredPort: null,
    profileId: null,
    ...overrides,
  };
}

const gateway = eero("gateway", { isGateway: true, backhaul: null });
const wired = eero("wired", { upstream: gateway.id, backhaul: "wired" });
const wireless = eero("wireless", { upstream: wired.id, backhaul: "wireless" });

function assertTree(snapshot: ReturnType<typeof buildNetworkTopology>, expectedEntities: string[]) {
  expect(snapshot.rootId).toBe(key("network", snapshot.networkId, snapshot.networkId));
  expect(snapshot.nodes.get(snapshot.rootId)?.parentId).toBeNull();

  const visited = new Set<string>();
  const pending = [snapshot.rootId];
  while (pending.length > 0) {
    const id = pending.pop()!;
    expect(visited.has(id), `Duplicate or cycle at ${id}`).toBe(false);
    visited.add(id);
    const node = snapshot.nodes.get(id)!;
    expect(node.id).toBe(id);
    for (const childId of node.children) {
      expect(snapshot.nodes.get(childId)?.parentId).toBe(id);
      pending.push(childId);
    }
  }
  expect(visited.size).toBe(snapshot.nodes.size);
  const entityIds = [...snapshot.nodes.values()]
    .filter(({ kind }) => kind === "eero" || kind === "device")
    .map(({ id }) => id);
  expect(entityIds.sort()).toEqual(expectedEntities.sort());
}

describe("buildNetworkTopology", () => {
  it("retains mixed multihop backhaul and gateway-direct and satellite clients", () => {
    const direct = client("020000000001", { eeroId: gateway.id });
    const deep = client("020000000002", { eeroId: wireless.id });
    const snapshot = build({ eeros: [wireless, gateway, wired], devices: [deep, direct] });

    assertTree(snapshot, [key("eero", gateway.id), key("eero", wired.id), key("eero", wireless.id), key("device", direct.id), key("device", deep.id)]);
    expect(snapshot.nodes.get(key("eero", gateway.id))?.parentId).toBe(snapshot.rootId);
    expect(snapshot.nodes.get(key("eero", wired.id))).toMatchObject({
      parentId: key("eero", gateway.id),
      link: { kind: "wired", provenance: "reported" },
    });
    expect(snapshot.nodes.get(key("eero", wireless.id))).toMatchObject({
      parentId: key("eero", wired.id),
      link: { kind: "wireless", provenance: "reported" },
    });
    expect(snapshot.nodes.get(key("device", direct.id))?.parentId).toBe(key("eero", gateway.id));
    expect(snapshot.nodes.get(key("device", deep.id))?.parentId).toBe(key("eero", wireless.id));
  });

  it("places missing gateway and missing client parents under an explicit fallback", () => {
    const orphan = client("020000000003", { eeroId: "absent-client-parent" });
    const satellite = eero("satellite", { upstream: "absent-gateway", backhaul: "wireless" });
    const snapshot = build({ eeros: [satellite], devices: [orphan] });

    assertTree(snapshot, [key("eero", satellite.id), key("device", orphan.id)]);
    for (const id of [key("eero", satellite.id), key("device", orphan.id)]) {
      expect(snapshot.nodes.get(id)).toMatchObject({
        parentId: key("group", "unresolved"),
        link: { provenance: "unresolved" },
      });
    }
  });

  it("separates a last-known offline association from the current topology", () => {
    const offline = client("020000000004", { eeroId: gateway.id, connected: false, band: null, lastActive: "2026-12-01T10:00:00.000Z" });
    const snapshot = build({ eeros: [gateway], devices: [offline] });

    assertTree(snapshot, [key("eero", gateway.id), key("device", offline.id)]);
    expect(snapshot.nodes.get(key("device", offline.id))).toMatchObject({
      parentId: key("group", "offline"),
      attachedEeroId: null,
      historicalEeroId: gateway.id,
    });
  });

  it("keeps one node per identity and collapses a built-in eero matched by MAC", () => {
    const echo = eero("echo", { kind: "builtin", upstream: gateway.id, mac: "02:00:00:00:00:05", backhaul: "wireless" });
    const echoAsClient = client("020000000005", { eeroId: gateway.id, mac: "02:00:00:00:00:05" });
    const handset = client("020000000006", { eeroId: echo.id });
    const snapshot = build({
      eeros: [gateway, wired, { ...wired }, echo],
      devices: [echoAsClient, handset, { ...handset }],
    });

    assertTree(snapshot, [key("eero", gateway.id), key("eero", wired.id), key("eero", echo.id), key("device", handset.id)]);
    expect(snapshot.nodes.get(key("device", handset.id))?.parentId).toBe(key("eero", echo.id));
  });

  it("breaks cyclic and self-referential associations, keeping all members reachable", () => {
    const a = eero("loop-a", { upstream: "loop-b", backhaul: "wireless" });
    const b = eero("loop-b", { upstream: a.id, backhaul: "wireless" });
    const self = eero("self", { upstream: "self", backhaul: "wired" });
    const downstream = eero("downstream", { upstream: a.id, backhaul: "wireless" });
    const snapshot = build({ eeros: [gateway, a, b, self, downstream] });

    assertTree(snapshot, [gateway, a, b, self, downstream].map(({ id }) => key("eero", id)));
    expect(snapshot.nodes.get(key("eero", self.id))?.parentId).toBe(key("group", "unresolved"));
    expect([a, b].some(({ id }) => snapshot.nodes.get(key("eero", id))?.parentId === key("group", "unresolved"))).toBe(true);
  });

  it("uses reported ports only when other link and association evidence agrees", () => {
    const port = { eeroId: wired.id, port: 1, speedMbps: 1000 };
    const reported = client("020000000008", { band: null, wiredPort: port });
    const parentConflict = client("020000000009", { band: "wired", wiredPort: port, eeroId: gateway.id });
    const linkConflict = client("02000000000a", { band: "5", wiredPort: port, eeroId: wired.id });
    const duplicate = client("02000000000b", { eeroId: gateway.id });
    const mediumConflict = client("02000000000e", { eeroId: gateway.id });
    const snapshot = build({
      eeros: [gateway, wired],
      devices: [reported, parentConflict, linkConflict, duplicate, { ...duplicate, eeroId: wired.id }, mediumConflict, { ...mediumConflict, band: "wired" }],
    });

    assertTree(snapshot, [
      ...[gateway, wired].map(({ id }) => key("eero", id)),
      ...[reported, parentConflict, linkConflict, duplicate, mediumConflict].map(({ id }) => key("device", id)),
    ]);
    expect(snapshot.nodes.get(key("device", reported.id))).toMatchObject({
      parentId: key("eero", wired.id),
      attachedEeroId: wired.id,
      link: { kind: "wired", provenance: "reported" },
    });
    for (const [id, kind] of [
      [parentConflict.id, "wired"], [linkConflict.id, "unknown"], [duplicate.id, "wireless"], [mediumConflict.id, "unknown"],
    ] as const) {
      expect(snapshot.nodes.get(key("device", id))).toMatchObject({
        parentId: key("group", "unresolved"),
        attachedEeroId: null,
        link: { kind, provenance: "unresolved", reason: expect.any(String) },
      });
    }
  });

  it("labels the gateway by role in bridge mode and distinguishes zero usage from missing usage", () => {
    const network: Network = {
      ...fixture.network,
      id: networkId,
      connectionMode: "bridged",
      eeroCount: 1,
      devicesOnline: 2,
      isp: null,
      updateAvailable: null,
      selected: true,
      counts: { eeros: 1, devices: 2, profiles: 1 },
    };
    const profile: Profile = {
      id: "kids",
      name: "Kids",
      state: "active",
      paused: false,
      deviceIds: ["02000000000c"],
      devicesOnline: 1,
      schedules: [],
      nextChange: null,
    };
    const measured = client("02000000000c", { eeroId: gateway.id, profileId: profile.id });
    const unmeasured = client("02000000000d", { eeroId: gateway.id });
    const usage: UsageBreakdown = {
      by: "device",
      range: "day",
      rows: [{ id: measured.id, name: measured.name, down: 0, up: 0, share: 0 }],
      total: { down: 0, up: 0 },
    };
    const snapshot = build({ network, eeros: [gateway], devices: [measured, unmeasured], profiles: [profile], usage });

    expect(snapshot.nodes.get(key("eero", gateway.id))).toMatchObject({ role: "Mesh gateway", label: gateway.location });
    expect(snapshot.nodes.get(key("device", measured.id))).toMatchObject({ profileName: "Kids", usage: { down: 0, up: 0 } });
    expect(snapshot.nodes.get(key("device", unmeasured.id))).toMatchObject({ profileName: null, usage: null });
  });

  it("keeps a client's identity stable across roaming and isolates it across networks", () => {
    const device = client("020000000007", { eeroId: gateway.id });
    const input = { eeros: [gateway, wired, wireless], devices: [device] };
    const before = build(input);
    const after = build({ ...input, devices: [{ ...device, eeroId: wireless.id, band: "6" }] });
    const other = buildNetworkTopology({ ...input, networkId: "demo/second" });
    const id = key("device", device.id);

    expect(before.nodes.get(id)?.parentId).toBe(key("eero", gateway.id));
    expect(after.nodes.get(id)?.parentId).toBe(key("eero", wireless.id));
    expect(after.nodes.get(key("eero", gateway.id))?.children).not.toContain(id);
    expect(after.nodes.get(key("eero", wireless.id))?.children).toContain(id);
    expect(other.nodes.has(id)).toBe(false);
    expect(other.nodes.has(key("device", device.id, "demo/second"))).toBe(true);
  });

  it("ships a demo scenario with 500 clients plus one overlapping extender record", () => {
    const fixtures = createFixtures(now);
    expect(applyScenario(fixtures, "large_network", now)).toEqual({ signedIn: true, reads: "normal" });
    const { devices, eeros, builtinEeros } = fixtures.networks[0]!;
    expect(devices).toHaveLength(501);
    expect(new Set(devices.map(({ id }) => id)).size).toBe(501);
    const counts = { total: null, wired: null, wireless: null };
    const normalized = build({ devices, eeros: [...eeros, ...builtinEeros].map((eero) => ({ ...eero, clients: counts })) });
    expect([...normalized.nodes.values()].filter((node) => node.kind === "device")).toHaveLength(500);
  });

  it("joins all 500 client measurements and checks controlled timing on request", () => {
    const eeros = [gateway, wired, wireless];
    const devices = Array.from({ length: 500 }, (_, i) =>
      client((0x020000000100 + i).toString(16).padStart(12, "0"), { eeroId: eeros[i % eeros.length]!.id }),
    );
    const usage: UsageBreakdown = {
      by: "device",
      range: "day",
      rows: devices.map(({ id, name }) => ({ id, name, down: 50, up: 1, share: 0.2 })),
      total: { down: 25_000, up: 500 },
    };
    const input = { eeros, devices, usage };
    const snapshot = build(input);
    assertTree(snapshot, [...eeros.map(({ id }) => key("eero", id)), ...devices.map(({ id }) => key("device", id))]);
    expect([...snapshot.nodes.values()].filter((node) => node.kind === "device" && node.usage?.down === 50)).toHaveLength(500);

    // Concurrent Vitest workers can deschedule this one. Time the same fixture in isolation.
    if (process.env.EERO_TOPOLOGY_BENCHMARK !== "1") return;
    for (let i = 0; i < 15; i++) build(input);
    const durations = Array.from({ length: 40 }, () => {
      const start = performance.now();
      build(input);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1]!;
    console.info(`500-client composition p95 ${p95.toFixed(2)} ms`);
    expect(p95).toBeLessThan(50);
  });
});

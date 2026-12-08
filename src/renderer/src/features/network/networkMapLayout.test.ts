import { describe, expect, it } from "vitest";

import { createFixtures } from "../../../../core/demo/fixtures";
import { applyScenario } from "../../../../core/demo/scenario";
import type { EeroPort } from "../../../../core/model";
import { buildNetworkTopology } from "../../../../core/networkTopology";
import { filterTopology } from "./networkFilter";
import { historicalClientPath } from "./networkHistory";
import { networkMapLinkStyle, networkMapSignal, wiredLinkFor } from "./networkLinkHealth";
import { fitNetworkMap, groupNetworkMap, layoutNetworkMap } from "./networkMapLayout";
import { layoutNetworkTopology } from "./networkTopologyLayout";

function topology(large = false) {
  const now = Date.UTC(2026, 11, 1);
  const fixtures = createFixtures(now);
  if (large) applyScenario(fixtures, "large_network", now);
  const { network, eeros, builtinEeros, devices } = fixtures.networks[0]!;
  return buildNetworkTopology({
    networkId: network.id,
    devices,
    eeros: [...eeros, ...builtinEeros].map((eero) => ({ ...eero, clients: { total: null, wired: null, wireless: null } })),
  });
}

function ethernetPort(overrides: Partial<EeroPort> = {}): EeroPort {
  return {
    number: 1, name: null, status: "up", speedMbps: 1000, supportedMbps: 1000, isWan: false,
    poe: null, mac: null, attached: null, attachments: [], actions: [], ...overrides,
  };
}

describe("network topology layout", () => {
  it.each([false, true])("keeps the gateway centered and fans out only from actual parents (compact %s)", (compact) => {
    const snapshot = topology();
    const layout = layoutNetworkTopology(snapshot, null, new Set(), null, compact);
    const root = layout.nodes.get(snapshot.rootId)!;
    const gateway = layout.nodes.get(layout.hubId!)!;
    expect(root.x + root.width / 2).toBe(layout.width / 2);
    expect(gateway.x + gateway.width / 2).toBe(layout.width / 2);
    expect(layout.nodes.size).toBe(snapshot.nodes.size);
    expect(layout.edges).toHaveLength(snapshot.nodes.size - 1);

    const cards = [...layout.nodes.values()];
    for (const [index, card] of cards.entries()) {
      expect(card.x).toBeGreaterThan(0);
      expect(card.x + card.width).toBeLessThan(layout.width);
      expect(card.y + card.height).toBeLessThan(layout.height);
      for (const other of cards.slice(index + 1)) {
        expect(card.x + card.width <= other.x || other.x + other.width <= card.x ||
          card.y + card.height <= other.y || other.y + other.height <= card.y).toBe(true);
      }
    }
    for (const { node, points, path } of layout.edges) {
      const parent = layout.nodes.get(node.parentId!)!;
      const card = layout.nodes.get(node.id)!;
      const start = points[0]!;
      const end = points.at(-1)!;
      expect(start).toEqual({ x: parent.x + parent.width / 2, y: parent.y + parent.height });
      expect(path).toMatch(/^M .+ C /);
      expect(end.x).toBeGreaterThanOrEqual(card.x);
      expect(end.x).toBeLessThan(card.x + card.width);
      expect(end.y).toBeGreaterThanOrEqual(card.y);
      expect(end.y).toBeLessThan(card.y + card.height);
      expect(card.y).toBeGreaterThan(start.y);
    }

    const included = filterTopology(snapshot, "Flaky Plug", "all")!;
    const filtered = layoutNetworkTopology(snapshot, included, new Set(), null, compact);
    expect(new Set(filtered.nodes.keys())).toEqual(included);
    expect(filtered.edges.every(({ node }) => included.has(node.parentId!))).toBe(true);
  });

  it("fits a dense inventory and brings all clients into view when their branches expand", () => {
    const snapshot = topology(true);
    const collapsed = layoutNetworkTopology(snapshot, null, new Set(), null, false);
    expect(collapsed.expansions.length).toBeGreaterThan(0);
    expect(collapsed.nodes.size).toBeLessThan(snapshot.nodes.size);
    const expanded = layoutNetworkTopology(snapshot, null, new Set(collapsed.expansions.map(({ id }) => id)), null, false);
    expect(expanded.nodes.size).toBe(snapshot.nodes.size);
    expect(expanded.expansions.every((branch) => branch.expanded)).toBe(true);
    expect(expanded.expansionPaths.every((path) => path.includes(" C "))).toBe(true);
    const zoom = fitNetworkMap(expanded, { width: 1024, height: 680 }, 1.15);
    expect(expanded.width * zoom).toBeLessThanOrEqual(1024);
    expect(expanded.height * zoom).toBeLessThanOrEqual(680);
  });
});

describe("network map layout", () => {
  it("renders only the recorded client attachment, with the current mesh upstream", () => {
    const snapshot = topology();
    const client = [...snapshot.nodes.values()].find((node) => node.kind === "device" && node.entityId === "024d55100001");
    if (client?.kind !== "device") throw new Error("Missing demo client");
    const sample = { atMs: 1, status: "connected", apId: "80013", band: "5", signalDbm: -82,
      rxMbps: 100, txMbps: 75, provenance: "demo" } as const;
    const result = historicalClientPath(snapshot, client, { kind: "sample", sample });
    expect(result.path.map((id) => result.snapshot.nodes.get(id)?.label)).toEqual([client.label, "Upstairs Hall", "Living Room"]);
    expect(layoutNetworkMap(result.snapshot, null).edges.filter(({ node }) => node.kind === "device")).toMatchObject([
      { node: { parentId: result.path[1], device: { signal: { dbm: -82 }, band: "5", wiredPort: null } } },
    ]);
    expect(snapshot.nodes.get(client.id)).toBe(client);
    for (const changes of [{ apId: "removed-eero" }, { status: "offline" as const }]) {
      const absent = historicalClientPath(snapshot, client, { kind: "sample", sample: { ...sample, ...changes } });
      expect(absent.path).toEqual([]);
      expect(absent.snapshot.nodes.has(client.id)).toBe(false);
    }
  });
  it("groups direct device attachments and keeps offline devices separate", () => {
    const snapshot = topology();
    const { gateways, meshNodes, unattached } = groupNetworkMap(snapshot, null);
    expect(gateways.map(({ node }) => node.label)).toEqual(["Living Room"]);
    expect(meshNodes.find(({ node }) => node.label === "Garage")).toMatchObject({
      upstream: "Office", clients: expect.arrayContaining([expect.objectContaining({ label: "Flaky Plug" })]),
    });
    expect(unattached.some(({ node, clients }) => node.entityId === "offline" && clients.every((client) => !client.device.connected))).toBe(true);
    const visible = [...gateways, ...meshNodes, ...unattached].flatMap(({ clients }) => clients.map(({ id }) => id));
    expect(visible.sort()).toEqual([...snapshot.nodes.values()].filter(({ kind }) => kind === "device").map(({ id }) => id).sort());
  });

  it("lays out the network, gateway and mesh children in top-down tiers with clear right-angle connectors", () => {
    const snapshot = topology();
    const { hubId, nodes, edges, width, height } = layoutNetworkMap(snapshot, null);
    expect([...nodes.keys()].sort()).toEqual([...snapshot.nodes.keys()].sort());
    expect(edges.map(({ node }) => node.id).sort()).toEqual([...nodes.keys()].filter((id) => id !== snapshot.rootId).sort());
    const hub = nodes.get(hubId!)!;
    const root = nodes.get(snapshot.rootId)!;
    expect(hub.node.label).toBe("Living Room");
    expect(root.x + root.width / 2).toBeCloseTo(width / 2);
    expect(hub.y).toBeGreaterThan(root.y + root.height);

    const cards = [...nodes.values()];
    const office = cards.find(({ node }) => node.label === "Office")!;
    expect(office.node.parentId).toBe(hubId);
    expect(cards.find(({ node }) => node.label === "Upstairs Hall")?.y).toBe(office.y);
    expect(cards.find(({ node }) => node.label === "Garage")?.node.parentId).toBe(office.node.id);
    for (const [index, card] of cards.entries()) {
      expect(card.x).toBeGreaterThan(0);
      expect(card.y).toBeGreaterThan(0);
      for (const other of cards.slice(index + 1)) {
        expect(card.x + card.width <= other.x || other.x + other.width <= card.x ||
          card.y + card.height <= other.y || other.y + other.height <= card.y).toBe(true);
      }
      expect(card.x + card.width).toBeLessThan(width);
      expect(card.y + card.height).toBeLessThan(height);
    }
    for (const { node, points } of edges) {
      const parent = nodes.get(node.parentId!)!;
      const card = nodes.get(node.id)!;
      expect(points[0]!.y).toBe(parent.y + parent.height);
      expect(points[0]!.x).toBeGreaterThan(parent.x);
      expect(points[0]!.x).toBeLessThan(parent.x + parent.width);
      expect(points.at(-1)).toEqual(node.kind === "device"
        ? { x: card.x, y: card.y + card.height / 2 }
        : { x: card.x + card.width / 2, y: card.y });
      expect(card.y).toBeGreaterThan(parent.y + parent.height);
      for (let index = 1; index < points.length; index++) {
        const from = points[index - 1]!;
        const to = points[index]!;
        expect(from.x === to.x || from.y === to.y).toBe(true);
        for (const box of cards) {
          const crosses = Math.max(from.x, to.x) > box.x && Math.min(from.x, to.x) < box.x + box.width &&
            Math.max(from.y, to.y) > box.y && Math.min(from.y, to.y) < box.y + box.height;
          if (crosses) throw new Error(`Connector to ${node.label} crosses ${box.node.label}`);
        }
      }
    }
  });

  it.each([false, true])("keeps parallel routes separate in the default chart (compact %s)", (compact) => {
    const snapshot = topology();
    const { edges } = layoutNetworkMap(snapshot, null, undefined, null, compact);
    const tracks = new Map<string, { start: number; end: number; id: string; label: string }[]>();
    for (const { node, points } of edges) {
      for (let index = 1; index < points.length; index++) {
        const from = points[index - 1]!;
        const to = points[index]!;
        const vertical = from.x === to.x;
        const key = vertical ? `x:${from.x}` : `y:${from.y}`;
        const values = vertical ? [from.y, to.y] : [from.x, to.x];
        const start = Math.min(...values);
        const end = Math.max(...values);
        const track = tracks.get(key) ?? [];
        const overlap = track.find((line) => line.id !== node.id && start < line.end && end > line.start);
        expect(overlap, `${node.label} shares a track with ${overlap?.label}`).toBeUndefined();
        track.push({ id: node.id, label: node.label, start, end });
        tracks.set(key, track);
      }
    }
  });

  it("starts keyboard navigation at the network when the gateway is outside a filtered path", () => {
    const snapshot = topology();
    const included = filterTopology(snapshot, "Kitchen Echo", "all")!;
    expect(layoutNetworkMap(snapshot, included).hubId).toBe(snapshot.rootId);
  });

  it("distinguishes wired, unrated, and each measured wireless signal band", () => {
    const snapshot = topology();
    const office = [...snapshot.nodes.values()].find((node) => node.kind === "eero" && node.label === "Office")!;
    const watch = [...snapshot.nodes.values()].find((node) => node.kind === "device" && node.label === "Alex's Apple Watch")!;
    if (office.kind !== "eero" || watch.kind !== "device") throw new Error("Missing signal fixtures");
    expect(networkMapLinkStyle(office)).toBe("wireless");
    expect(networkMapLinkStyle({ ...office, link: { ...office.link, kind: "wired" } })).toBe("wired");
    expect(networkMapLinkStyle({ ...office, link: { ...office.link, provenance: "unresolved" } })).toBe("neutral");
    for (const [bars, quality] of [[5, "strong"], [3, "strong"], [2, "medium"], [1, "weak"], [0, "weak"], [null, null]] as const) {
      expect(networkMapSignal({ ...office, eero: { ...office.eero, meshBars: bars, signalDbm: null } })).toBe(quality);
    }
    for (const [dbm, quality] of [[-65, "strong"], [-66, "medium"], [-75, "medium"], [-76, "weak"], [null, null]] as const) {
      expect(networkMapSignal({ ...watch, device: { ...watch.device, signal: { dbm, bars: null } } })).toBe(quality);
    }
    expect(networkMapSignal({ ...office, link: { ...office.link, kind: "wired" } })).toBeNull();
    expect(networkMapSignal({ ...office, link: { ...office.link, provenance: "unresolved" } })).toBeNull();
  });

  it("uses reported port speed and carrier state for solid Ethernet links", () => {
    const snapshot = topology();
    const imac = [...snapshot.nodes.values()].find((node) => node.kind === "device" && node.label === "Office iMac");
    if (imac?.kind !== "device" || !imac.attachedEeroId || !imac.device.wiredPort) throw new Error("Missing wired demo client");
    const port = ethernetPort({ number: imac.device.wiredPort.port, speedMbps: 5000, supportedMbps: 5000 });
    const withPort = (change: Partial<EeroPort>) => new Map([[imac.attachedEeroId!, [{ ...port, ...change }]]]);
    expect(networkMapLinkStyle(imac)).toBe("wired");
    expect(wiredLinkFor(imac, snapshot, withPort({}))).toEqual({ state: "connected", speedMbps: 5000, supportedMbps: 5000 });
    expect(wiredLinkFor(imac, snapshot, withPort({ speedMbps: 2500 }))).toEqual({ state: "slow", speedMbps: 2500, supportedMbps: 5000 });
    expect(wiredLinkFor(imac, snapshot, withPort({ speedMbps: 100, supportedMbps: null }))).toMatchObject({ state: "connected" });
    const zeroSpeed = { ...imac, device: { ...imac.device, wiredPort: { ...imac.device.wiredPort, speedMbps: 0 } } };
    expect(wiredLinkFor(zeroSpeed, snapshot, withPort({ speedMbps: null }))).toMatchObject({ state: "connected", speedMbps: null });
    expect(wiredLinkFor(imac, snapshot, withPort({ status: "down" }))).toMatchObject({ state: "disconnected", speedMbps: null });
    expect(wiredLinkFor(imac, snapshot, withPort({ status: "disabled" }))).toMatchObject({ state: "disconnected" });
    expect(wiredLinkFor(imac, snapshot, withPort({ status: "down", number: port.number + 1 }))).toMatchObject({ state: "connected" });
    expect(wiredLinkFor(imac, snapshot, withPort({ status: "down", isWan: true }))).toMatchObject({ state: "connected" });
    expect(wiredLinkFor(imac, snapshot, new Map())).toMatchObject({ state: "connected", supportedMbps: null });
    expect(wiredLinkFor({ ...imac, link: { ...imac.link, provenance: "unresolved" } }, snapshot, withPort({}))).toBeNull();
  });

  it("shows a last-known Ethernet client as disconnected without assigning it a current parent", () => {
    const { network, eeros, devices } = createFixtures(Date.UTC(2026, 11, 1)).networks[0]!;
    const source = devices.find((device) => device.band === "wired")!;
    const offline = { ...source, band: null, wiredPort: null, connected: false, lastKnownBand: "wired" as const };
    const snapshot = buildNetworkTopology({ networkId: network.id, devices: [offline], eeros: eeros.map((eero) => ({
      ...eero, clients: { total: null, wired: null, wireless: null },
    })) });
    const node = [...snapshot.nodes.values()].find((node) => node.kind === "device")!;
    expect(node).toMatchObject({ attachedEeroId: null, historicalEeroId: source.eeroId });
    expect(snapshot.nodes.get(node.parentId!)).toMatchObject({ kind: "group", entityId: "offline" });
    expect(networkMapLinkStyle(node)).toBe("wired");
    expect(wiredLinkFor(node, snapshot, new Map())).toMatchObject({ state: "disconnected" });
    expect(filterTopology(snapshot, "", "wired")?.has(node.id)).toBe(true);
  });

  it("compares wired backhaul with the lower rating when both eero ports report one", () => {
    const snapshot = topology();
    const office = [...snapshot.nodes.values()].find((node) => node.kind === "eero" && node.label === "Office");
    if (office?.kind !== "eero" || !office.parentId) throw new Error("Missing backhaul fixture");
    const gatewayId = snapshot.nodes.get(office.parentId)!.entityId;
    const backhaul = { ...office, link: { ...office.link, kind: "wired" as const }, eero: { ...office.eero, backhaul: "wired" as const } };
    const toOffice = ethernetPort({ supportedMbps: 5000, speedMbps: 2500, attachments: [{ eeroId: office.entityId, deviceId: null, name: null }] });
    const toGateway = ethernetPort({ supportedMbps: 2500, speedMbps: 2500, attachments: [{ eeroId: gatewayId, deviceId: null, name: null }] });
    const ports = new Map([[gatewayId, [toOffice]], [office.entityId, [toGateway]]]);
    expect(wiredLinkFor(backhaul, snapshot, ports)).toEqual({ state: "connected", speedMbps: 2500, supportedMbps: 2500 });
    expect(wiredLinkFor(backhaul, snapshot, new Map([[gatewayId, [toOffice]]]))).toMatchObject({ state: "slow" });
    expect(wiredLinkFor({ ...backhaul, eero: { ...backhaul.eero, status: "offline" } }, snapshot, ports)).toMatchObject({ state: "disconnected" });
  });

  it("fits the whole diagram inside narrow, desktop, and wide viewports", () => {
    const snapshot = topology();
    const layout = layoutNetworkMap(snapshot, null);
    const compact = layoutNetworkMap(snapshot, null, undefined, null, true);
    const narrow = { width: 560, height: 470 };
    expect(compact.width).toBeLessThan(layout.width);
    expect([...compact.nodes.keys()].sort()).toEqual([...layout.nodes.keys()].sort());
    expect(fitNetworkMap(compact, narrow)).toBeGreaterThan(fitNetworkMap(layout, narrow));
    expect(fitNetworkMap(layout, { width: 900, height: 500 })).toBeGreaterThan(0.65);
    for (const viewport of [{ width: 560, height: 470 }, { width: 900, height: 500 }, { width: 3530, height: 1750 }]) {
      const scale = fitNetworkMap(layout, viewport);
      expect(layout.width * scale).toBeLessThanOrEqual(viewport.width + 0.001);
      expect(layout.height * scale).toBeLessThanOrEqual(viewport.height + 0.001);
      expect(Math.min(viewport.width - layout.width * scale, viewport.height - layout.height * scale)).toBeCloseTo(0);
    }
    expect(fitNetworkMap(layout, { width: 0, height: 0 })).toBe(1);
  });

  it("shows only matching inventory and its actual path in both diagram and groups", () => {
    const snapshot = topology();
    const includedIds = filterTopology(snapshot, "Alex's Apple Watch", "all")!;
    const { nodes, edges } = layoutNetworkMap(snapshot, includedIds);
    expect([...nodes.keys()].sort()).toEqual([...includedIds].sort());
    expect(edges.map(({ node }) => node.id)).toHaveLength(includedIds.size - 1);

    const filtered = groupNetworkMap(snapshot, includedIds);
    expect(filtered.gateways[0]?.clients).toEqual([]);
    expect(filtered.meshNodes.map(({ node, clients }) => [node.label, clients.map(({ label }) => label)])).toEqual([
      ["Office", ["Alex's Apple Watch"]],
    ]);
    expect(filtered.unattached).toEqual([]);
  });

  it("bounds the large overview and exposes every device by expanding branches", () => {
    const snapshot = topology(true);
    const overview = layoutNetworkMap(snapshot, null);
    expect(overview.nodes.size).toBeLessThan(70);
    expect(overview.expansions.length).toBeGreaterThan(0);
    expect([...overview.nodes.values()].filter(({ node }) => node.kind === "eero")).toHaveLength(5);
    const hidden = [...snapshot.nodes.values()].find((node) => node.kind === "device" && !overview.nodes.has(node.id))!;
    expect(layoutNetworkMap(snapshot, null, new Set(), hidden.id).nodes.has(hidden.id)).toBe(true);

    const expanded = layoutNetworkMap(snapshot, null, new Set(overview.expansions.map(({ id }) => id)));
    expect([...expanded.nodes.values()].filter(({ node }) => node.kind === "device")).toHaveLength(500);
    expect(expanded.edges).toHaveLength(expanded.nodes.size - 1);
    expect(expanded.expansions.every(({ expanded }) => expanded)).toBe(true);
  });
});

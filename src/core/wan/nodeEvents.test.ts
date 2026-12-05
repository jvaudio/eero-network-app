import { describe, expect, it, vi } from "vitest";
import type { Engine } from "../engine";
import { createMonitoringSource, NODE_FIRMWARE_FEED, NODE_STATUS_FEED } from "../monitoring/source";
import type { MonitoringObservation, MonitoringSource, MonitoringStore } from "../monitoring/types";
import { nodeTimelineEvents } from "./nodeEvents";

const window = { networkId: "site-a", from: 20, to: 100 };
const provider: MonitoringSource = { kind: "fake", viewpoint: "eero-cloud" };
const live: MonitoringSource = { kind: "eero-cloud", viewpoint: "eero-cloud" };

function snapshot(kind: string, at: number, value: string | null, source = provider): MonitoringObservation {
  return {
    kind, id: `${kind}:${at}`, observedAt: at, collectedAt: at, source,
    freshness: { state: "current", expiresAt: at + 40 },
    data: { networkId: window.networkId, scope: "inventory", nodes: [{ id: "node-a", value }] },
  };
}

function gap(from: number, to: number, feed?: string, source: MonitoringSource = { kind: "local" }): MonitoringObservation {
  return {
    kind: "gap", id: `gap:${from}:${to}`, observedAt: to, collectedAt: to, source,
    freshness: { state: "historical" }, data: { from, to, ...(feed ? { feed } : {}) },
  };
}

describe("WAN node timeline", () => {
  it("bounds status and firmware changes by the previous observation, including before the window", () => {
    const rows = [
      snapshot(NODE_FIRMWARE_FEED, 40, "v2", live), snapshot(NODE_STATUS_FEED, 35, "offline", live),
      snapshot(NODE_STATUS_FEED, 10, "online", live), snapshot(NODE_FIRMWARE_FEED, 11, "v1", live),
      snapshot(NODE_STATUS_FEED, 37, "offline", live),
    ];
    expect(nodeTimelineEvents(rows, window, live)).toEqual([
      { kind: "node", observedAt: 35, previousObservedAt: 10, source: "monitor", networkId: window.networkId,
        deviceIds: ["node-a"], summary: "Node status changed between inventory observations" },
      { kind: "firmware", observedAt: 40, previousObservedAt: 11, source: "monitor", networkId: window.networkId,
        deviceIds: ["node-a"], summary: "Node firmware changed between inventory observations" },
    ]);
  });

  it("keeps sources, viewpoints, and site partitions distinct", () => {
    const rows = [
      snapshot(NODE_STATUS_FEED, 10, "online"), snapshot(NODE_STATUS_FEED, 30, "degraded", live),
      snapshot(NODE_STATUS_FEED, 24, "updating", { ...provider, viewpoint: "other" }),
      { ...snapshot(NODE_STATUS_FEED, 25, "offline"), data: { ...snapshot(NODE_STATUS_FEED, 25, "offline").data, networkId: "site-b" } },
      snapshot(NODE_STATUS_FEED, 31, "offline"),
    ];
    expect(nodeTimelineEvents(rows, window, provider)).toMatchObject([
      { observedAt: 31, previousObservedAt: 10, source: "synthetic" },
    ]);
    expect(nodeTimelineEvents(rows, window, live)).toEqual([]);
  });

  it("avoids comparisons across unknown values, missing nodes, ambiguous snapshots, and expired coverage", () => {
    const missing = snapshot(NODE_STATUS_FEED, 25, null);
    missing.data.nodes = [];
    const rows = [
      snapshot(NODE_STATUS_FEED, 10, "online"), snapshot(NODE_STATUS_FEED, 20, null), missing,
      snapshot(NODE_STATUS_FEED, 35, "degraded"), snapshot(NODE_STATUS_FEED, 40, "online"),
      snapshot(NODE_STATUS_FEED, 40, "offline"), snapshot(NODE_STATUS_FEED, 50, "offline"),
      snapshot(NODE_STATUS_FEED, 95, "updating"),
    ];
    expect(nodeTimelineEvents(rows, window, provider)).toEqual([]);
  });

  it("lets a feed gap interrupt only its own history and a lifecycle gap interrupt both", () => {
    const rows = [
      snapshot(NODE_STATUS_FEED, 10, "online"), snapshot(NODE_FIRMWARE_FEED, 10, "v1"),
      snapshot(NODE_STATUS_FEED, 30, "offline"), snapshot(NODE_FIRMWARE_FEED, 30, "v2"),
    ];
    expect(nodeTimelineEvents([...rows, gap(15, 30, NODE_FIRMWARE_FEED, provider)], window, provider)).toMatchObject([
      { kind: "node", observedAt: 30, previousObservedAt: 10 },
    ]);
    expect(nodeTimelineEvents([...rows, gap(20, 25)], window, provider)).toEqual([]);
    expect(nodeTimelineEvents([...rows, gap(20, 25, NODE_STATUS_FEED, live)], window, provider)).toHaveLength(2);
  });
});

it("uses the cache timestamp for node readings and bounds firmware attempts per site, including failures", async () => {
  let now = 10_000;
  let failed = false;
  const rows = new Map<string, MonitoringObservation[]>();
  const store = {
    enabledNetworkIds: async () => ["site-a", "site-b"],
    read: async (id: string) => ({ preferences: {}, observations: rows.get(id) ?? [] }),
  } as MonitoringStore;
  const execute = vi.fn(async (
    command: string,
    params?: { networkId: string },
    options?: { onObserved(at: number): void },
  ) => {
    options?.onObserved(now - 100);
    switch (command) {
      case "network.list": return { ok: true, result: [{ id: "site-a" }, { id: "site-b" }, { id: "disabled" }] };
      case "network.health": return { ok: true, result: { status: "online", internet: { ispUp: true },
        eeros: [{ id: "node-a", status: "degraded" }, { id: "builtin", status: "unknown" }] } };
      case "eero.list": return failed ? { ok: false, error: { code: "network_error" } } : { ok: true,
        result: [{ id: "node-a", firmware: "v1", kind: "eero" }, { id: "builtin", firmware: "unused", kind: "builtin" }] };
      default: return { ok: false, error: { code: params?.networkId ? "access_denied" : "bad_params" } };
    }
  });
  const source = createMonitoringSource({
    engine: { backend: { kind: "eero", fake: true }, execute } as unknown as Engine, store, now: () => now,
  });
  async function collect(site: string) {
    const collected = await source.collect(site, now);
    rows.set(site, [...(rows.get(site) ?? []), ...collected]);
    return collected;
  }
  const firmwareSiteCalls = () => execute.mock.calls.filter(([command]) => command === "eero.list")
    .map(([, params]) => params?.networkId);
  expect(await source.listNetworks()).toEqual(["site-a", "site-b"]);
  const first = await collect("site-a");
  expect(first.find(({ kind }) => kind === NODE_STATUS_FEED)).toMatchObject({
    observedAt: 9900, source: provider, data: { networkId: "site-a", scope: "inventory",
      nodes: [{ id: "node-a", value: "degraded" }, { id: "builtin", value: null }] },
  });
  expect(first.find(({ kind }) => kind === NODE_FIRMWARE_FEED)).toMatchObject({
    observedAt: 9900, data: { networkId: "site-a", nodes: [{ id: "node-a", value: "v1" }] },
  });
  ++now;
  await collect("site-a");
  await collect("site-b");
  expect(firmwareSiteCalls()).toEqual(["site-a", "site-b"]);
  expect(execute.mock.calls.filter(([command]) => command === "network.health")).toHaveLength(3);
  now = 610_000;
  failed = true;
  expect(await collect("site-a")).toContainEqual(expect.objectContaining({
    kind: "gap", source: provider, data: { feed: NODE_FIRMWARE_FEED, from: now, to: now + 600_000, reason: "source-unavailable" },
  }));
  ++now;
  await collect("site-a");
  expect(firmwareSiteCalls()).toEqual(["site-a", "site-b", "site-a"]);
});

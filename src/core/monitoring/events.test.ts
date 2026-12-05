import { describe, expect, it } from "vitest";
import { outageHistory, presenceHistory } from "./events";
import type { MonitoringData, MonitoringObservation, MonitoringSource } from "./types";

function entry(
  kind: string,
  time: number,
  data: MonitoringData,
  source: MonitoringSource = { kind: "fake", viewpoint: "fixture" },
  ttl = 20,
): MonitoringObservation {
  return {
    kind,
    id: JSON.stringify([kind, time, data, source]),
    observedAt: time,
    collectedAt: time,
    source,
    freshness: { state: "current", expiresAt: time + ttl },
    data,
  };
}

const presence = (time: number, connected: boolean) =>
  entry("presence", time, { deviceId: "test-a", connected, eeroId: "test-node" });

describe("presenceHistory", () => {
  it("debounces transitions across distinct observations and keeps repeatable alert IDs", () => {
    const observations = [
      presence(0, true), presence(5, false), presence(7, true),
      presence(10, false), presence(10, false), presence(17, false), presence(23, false),
    ];
    expect(presenceHistory(observations, "test-a", 22, 10).alerts).toEqual([]);
    const output = presenceHistory(observations, "test-a", 24, 10);
    expect(output.alerts).toEqual([{ id: '["test-a","offline",10]', at: 23, state: "offline", deviceId: "test-a" }]);
    expect(presenceHistory([...observations].reverse(), "test-a", 24, 10)).toEqual(output);
    expect(presenceHistory(observations, "test-b", 24, 10)).toEqual({ spans: [], alerts: [] });
  });

  it("records a restart gap and expiry without alerting on the next baseline", () => {
    const observations = [
      presence(0, true), presence(5, false), presence(15, false), presence(30, false),
      entry("gap", 30, { from: 9, to: 30, reason: "restart" }),
    ];
    const { spans, alerts } = presenceHistory(observations, "test-a", 60, 10);
    expect(alerts).toEqual([]);
    expect(spans.map(({ from, to, state }) => [from, to, state])).toEqual([
      [0, 5, "online"], [5, 9, "offline"], [9, 30, "unobserved"],
      [30, 50, "offline"], [50, 60, "unobserved"],
    ]);
  });
});

describe("outageHistory", () => {
  const edge = { kind: "host", viewpoint: "host-a" } as const;
  const anotherEdge = { kind: "host", viewpoint: "host-b" } as const;
  const healthy = { gateway: "up", wan: "up", cloud: "up" };
  const reach = (time: number, status: MonitoringData, source = edge as MonitoringSource) =>
    entry("reachability", time, { ...healthy, ...status }, source);

  it("distinguishes observed failure domains and displays stale coverage", () => {
    const observations = [
      reach(0, { gateway: "down", wan: "unknown", cloud: "unknown" }),
      reach(10, { wan: "down", cloud: "unknown" }),
      reach(20, { cloud: "down" }),
      reach(30, {}),
    ];
    const { intervals, current } = outageHistory(observations, 55);
    expect(intervals.map(({ state, durationMs }) => [state, durationMs])).toEqual([
      ["gateway", 10], ["wan", 10], ["cloud", 10], ["healthy", 20], ["unobserved", 5],
    ]);
    expect(current).toMatchObject([{ state: "unobserved", reason: "stale", source: edge }]);
  });

  it("shows a gap without a probe and the current state when a new sample arrives now", () => {
    const gap = entry("gap", 5, { from: 0, to: 5, reason: "restart" });
    expect(outageHistory([gap], 9).current).toMatchObject([{ from: 0, to: 9, state: "unobserved" }]);
    expect(outageHistory([gap, reach(5, {}), reach(7, { gateway: "down" })], 7).current)
      .toMatchObject([{ from: 7, to: 7, state: "gateway" }]);
  });

  it("keeps reports and host viewpoints separate and closes reports without a start time", () => {
    const provider = { kind: "eero-cloud" } as const;
    const observations = [
      reach(0, { wan: "down" }),
      reach(0, {}, anotherEdge),
      reach(0, { gateway: "down" }, provider),
      entry("provider-outage", 1, { state: "active", from: 0 }, provider),
      entry("gap", 6, { from: 5, to: 6, reason: "source-unavailable", feed: "reachability" }, edge),
      entry("provider-outage", 8, { state: "resolved" }, provider),
    ];
    expect(outageHistory(observations, 7).current).toMatchObject([
      { state: "unobserved", source: edge },
      { state: "healthy", source: anotherEdge },
      { state: "provider-outage", source: provider, attribution: "reported" },
    ]);
    const { intervals, current } = outageHistory(observations, 9);
    expect(current.map(({ source }) => source)).toEqual([edge, anotherEdge]);
    expect(intervals.filter(({ attribution }) => attribution === "reported")).toMatchObject([
      { from: 0, to: 8, durationMs: 8, state: "provider-outage", source: provider },
    ]);
  });
});

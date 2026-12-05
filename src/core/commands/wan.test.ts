import { describe, expect, it, vi } from "vitest";
import { composeBackend } from "../backend";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import { memoryMonitoringStore } from "../monitoring/store";
import { encodeWanMonitoringObservation, FIXTURE_WAN_VIEWPOINT } from "../wan/monitoring";
import { assessWanQuality, type WanProbeTarget } from "../wan/quality";
import type { WanHistoryResult } from "./wan";

const NOW = Date.parse("2026-11-12T22:41:00Z");
const MAPLE = "4821907";
const LAKE = "5130264";
const clock = () => NOW;

function fixtures() {
  const backend = createDemoBackend({ clock });
  return { backend, engine: createEngine({ backend, clock }) };
}

async function result<T>(execution: Promise<{ ok: true; result: T } | { ok: false; error: unknown }>) {
  const response = await execution;
  if (!response.ok) throw new Error(JSON.stringify(response.error));
  return response.result;
}

const roles: WanProbeTarget[] = ["gateway", "external", "external", "dns", "eero-cloud"];

describe("WAN commands", () => {
  it("dates a subscriber's plan for later scheduled gateway measurements only", async () => {
    let now = NOW - 30_000;
    const { backend: demo } = fixtures();
    const backend = composeBackend("eero", { auth: demo.auth, network: demo.network });
    const engine = createEngine({ backend, clock: () => now });
    expect(await result(engine.execute("internet.plan.set", { networkId: MAPLE, down: 100, up: 20 }))).toEqual({ down: 100, up: 20 });
    expect(await result(engine.execute("app.settings.get"))).not.toHaveProperty("planEffectiveFrom");
    now = NOW;
    await engine.monitoring.update(MAPLE, ({ observations }) => {
      for (const [observedAt, downMbps] of [[NOW - 60_000, 10], [NOW - 10_000, 70]] as const) {
        observations.push({
          id: `speed:${observedAt}`, kind: "speed", observedAt, collectedAt: observedAt,
          source: { kind: "eero-cloud" }, freshness: { state: "historical" },
          data: { downMbps, upMbps: 15, rating: "good", scheduled: true },
        });
      }
    });
    await result(engine.execute("internet.plan.set", { networkId: MAPLE, down: 100, up: 20, label: "Renamed plan" }));
    const report = await result(engine.execute<WanHistoryResult["evidence"]>("wan.evidence.export", { networkId: MAPLE }));
    expect(report.speed.download).toMatchObject({
      measurements: { count: 2, mean: 40 },
      planComparison: { advertisedMbps: 100, meanPercentOfPlan: 70, measurements: { count: 1 } },
    });
    expect(JSON.stringify(report)).not.toContain("Renamed plan");
    await result(engine.execute("internet.plan.set", { networkId: MAPLE, clear: true }));
    const cleared = await result(engine.execute<WanHistoryResult["evidence"]>("wan.evidence.export", { networkId: MAPLE }));
    expect(cleared.speed.download.planComparison).toBeNull();
  });
  it.each(["host", "demo", "fake"] as const)("reads retained %s quality only from the chosen site", async (kind) => {
    const demo = createDemoBackend({ clock });
    const eero = composeBackend("eero", { auth: demo.auth, network: demo.network });
    const backend = kind === "demo" ? demo : kind === "fake" ? { ...eero, fake: true as const } : eero;
    const monitoring = memoryMonitoringStore({ now: clock });
    const engine = createEngine({ backend, clock, monitoring });
    const viewpoint = kind === "host" ? "authorized-probe" : FIXTURE_WAN_VIEWPOINT;
    await monitoring.update(LAKE, (data) => {
      if (kind === "host") data.preferences.wanProbeViewpoint = viewpoint;
      data.observations.push(encodeWanMonitoringObservation(assessWanQuality({
        networkId: LAKE,
        observedAt: NOW - 33_000,
        origin: kind === "host" ? "desktop-local" : "synthetic",
        targets: roles.map((target, index) => ({
          target, targetId: String(index), attempted: 3, received: target === "dns" ? 0 : 3,
          latencyMs: target === "dns" ? null : 12, jitterMs: target === "dns" ? null : 2,
        })),
      }), { kind, viewpoint }, NOW - 30_000));
    });
    const read = vi.spyOn(monitoring, "read");
    const resultForLake = await result(engine.execute<WanHistoryResult>("wan.history", { networkId: LAKE }));
    expect(read.mock.calls).toEqual([[LAKE]]);
    expect(resultForLake).toMatchObject({
      availability: kind === "host" ? "recorded" : "synthetic",
      latestSample: kind === "host" ? null : { observedAt: NOW - 33_000, state: "dns-only" },
      evidence: {
        qualitySampleCount: 1,
        probeViewpoint: kind === "host" ? "desktop-local" : "synthetic",
        window: { maxSampleGapMs: kind === "host" ? 30_000 : 90_000 },
      },
    });
    const resultForMaple = await result(engine.execute<WanHistoryResult>("wan.history", { networkId: MAPLE }));
    expect(read.mock.calls).toEqual([[LAKE], [MAPLE]]);
    expect(resultForMaple.availability).toBe(kind === "demo" ? "synthetic" : "unavailable");
    expect(await result(engine.execute("wan.evidence.export", { networkId: LAKE }))).toEqual(resultForLake.evidence);
    expect(read.mock.calls).toEqual([[LAKE], [MAPLE], [LAKE]]);
  });

  it("reports synthetic degradation, isolated DNS failure, recovery and gaps with explicit timing", async () => {
    const { engine } = fixtures();
    const history = await result(engine.execute<WanHistoryResult>("wan.history"));
    expect(history).toMatchObject({
      networkId: MAPLE,
      range: "hour",
      availability: "synthetic",
      latestSample: { observedAt: NOW - 30_000, state: "healthy" },
      evidence: { probeViewpoint: "synthetic", window: { from: "2026-11-12T21:41:00.000Z", to: "2026-11-12T22:41:00.000Z" } },
    });
    expect(history.timeline.incidents.map(({ state, ending }) => ({ state, ending }))).toEqual([
      { state: "degraded", ending: "observed-recovery" },
      { state: "dns-only", ending: "observed-recovery" },
    ]);
    expect(history.timeline.incidents[0]?.relatedEvents).toEqual([
      expect.objectContaining({ kind: "node", source: "synthetic", attribution: "temporal-only", networkId: MAPLE }),
      expect.objectContaining({ kind: "client-association", source: "synthetic", attribution: "temporal-only", networkId: MAPLE, deviceIds: ["Demo laptop", "Demo office eero"] }),
    ]);
    expect(history.timeline.gaps).toContainEqual(expect.objectContaining({ reason: "lifecycle-gap" }));
    expect(history.evidence.targetSummaries).toContainEqual(expect.objectContaining({ target: "external", lossPercent: expect.any(Number) }));
    expect(history.evidence.targetSummaries.find(({ target }) => target === "external")?.lossPercent).toBeGreaterThan(0);
  });

  it("keeps a recorded zero speed in Demo evidence when example probes are shown", async () => {
    const { engine } = fixtures();
    const at = NOW - 5_000;
    await engine.monitoring.update(MAPLE, ({ observations }) => {
      observations.push({
        id: "demo-speed", kind: "speed", observedAt: at, collectedAt: at,
        source: { kind: "demo" }, freshness: { state: "historical" },
        data: { downMbps: 0, upMbps: null, scheduled: true },
      });
    });
    const report = await result(engine.execute<WanHistoryResult["evidence"]>("wan.evidence.export", { networkId: MAPLE }));
    expect(report.qualitySampleCount).toBeGreaterThan(0);
    expect(report.speed).toMatchObject({ download: { measurements: { count: 1, mean: 0 } }, upload: { measurements: null } });
  });

  it("exports only the redacted evidence and includes older observations in the 24-hour range", async () => {
    const { engine } = fixtures();
    const hour = await result(engine.execute<WanHistoryResult>("wan.history"));
    const day = await result(engine.execute<WanHistoryResult>("wan.history", { range: "day" }));
    expect(day.evidence.qualitySampleCount).toBeGreaterThan(hour.evidence.qualitySampleCount);
    expect(day.evidence.qualitySampleCount).toBeLessThanOrEqual(2880);
    expect(day.evidence.speed.download.measurements?.count).toBe(2);
    expect(day.timeline.incidents[0]?.state).toBe("cloud-only");
    const exportResult = await result(engine.execute<WanHistoryResult["evidence"]>("wan.evidence.export", { range: "day" }));
    expect(exportResult).toEqual(day.evidence);
    expect(JSON.stringify(exportResult)).not.toMatch(/4821907|demo-external|Firmware maintenance|networkId|targetId|deviceId|summary/);
  });

  it("uses the engine's validation, authentication and network scoping", async () => {
    const { engine } = fixtures();
    const lake = await result(engine.execute<WanHistoryResult>("wan.history", { networkId: "Lake Cabin" }));
    const maple = await result(engine.execute<WanHistoryResult>("wan.history"));
    expect(lake.networkId).toBe(LAKE);
    expect(lake.timeline.events.every(({ networkId }) => networkId === LAKE)).toBe(true);
    expect(lake.evidence.speed.download.measurements?.mean).not.toBe(maple.evidence.speed.download.measurements?.mean);
    for (const command of ["wan.history", "wan.evidence.export"]) {
      expect(await engine.execute(command, { range: "week" })).toMatchObject({ ok: false, error: { code: "bad_params" } });
      expect(await engine.execute(command, { networkId: "not-in-this-account" })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    }
    await result(engine.execute("auth.logout"));
    expect(await engine.execute("wan.history")).toMatchObject({ ok: false, error: { code: "not_signed_in" } });
    expect(await engine.execute("wan.evidence.export")).toMatchObject({ ok: false, error: { code: "not_signed_in" } });
  });

  it("exposes only an unobserved gap for an eero backend with no local history", async () => {
    const { backend: demo } = fixtures();
    const backend = composeBackend("eero", { auth: demo.auth, network: demo.network });
    const engine = createEngine({ backend, clock });
    const history = await result(engine.execute<WanHistoryResult>("wan.history"));
    expect(history).toMatchObject({
      availability: "unavailable",
      latestSample: null,
      timeline: { incidents: [], events: [], gaps: [{ from: NOW - 3_600_000, to: NOW, reason: "missing-samples" }] },
      evidence: { qualitySampleCount: 0, speed: { download: { measurements: null }, upload: { measurements: null } } },
    });
    expect(history.evidence.targetSummaries.every(({ attempted, lossPercent }) => attempted === 0 && lossPercent === null)).toBe(true);
    expect(await result(engine.execute("wan.evidence.export"))).toEqual(history.evidence);
  });
});

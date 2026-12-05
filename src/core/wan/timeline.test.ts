import { describe, expect, it } from "vitest";
import type { WanQualitySample, WanQualityState } from "./quality";
import { buildWanTimeline, type WanTimelineInput } from "./timeline";

const input: WanTimelineInput = {
  networkId: "site-a",
  origin: "synthetic",
  from: 0,
  to: 100,
  maxSampleGapMs: 25,
  correlationWindowMs: 5,
  samples: [],
  events: [],
}

function sample(observedAt: number, state: WanQualityState): WanQualitySample {
  return { observedAt, state, networkId: "site-a", origin: "synthetic", targets: [] };
}

describe("WAN incident timeline", () => {
  it("shows unexplained missing coverage around a known interruption without double-counting it", () => {
    const timeline = buildWanTimeline({
      ...input,
      samples: [sample(5, "degraded"), sample(70, "healthy"), sample(90, "healthy")],
      samplingGaps: [{ networkId: "site-a", origin: "synthetic", from: 35, to: 60 }],
    });
    expect(timeline.gaps).toEqual([
      { from: 5, to: 35, reason: "missing-samples" },
      { from: 35, to: 60, reason: "lifecycle-gap" },
    ]);
    expect(timeline.incidents[0]?.ending).toBe("sampling-gap");
  });
  it("returns sorted, site-scoped observations and labels related event provenance", () => {
    const timeline = buildWanTimeline({
      ...input,
      samples: [
        sample(30, "healthy"),
        sample(20, "degraded"),
        sample(10, "degraded"),
        { ...sample(12, "healthy"), networkId: "site-b" },
        { ...sample(13, "healthy"), origin: "desktop-local" },
        sample(100, "gateway-only"),
      ],
      events: [
        { networkId: "site-a", source: "monitor", kind: "node", deviceIds: ["node"], observedAt: 25 },
        { networkId: "site-a", source: "monitor", kind: "client-association", deviceIds: ["node", "client"], observedAt: 11 },
        { networkId: "site-a", source: "monitor", kind: "firmware", deviceIds: ["node"], observedAt: 10 },
        { networkId: "site-a", source: "configuration", kind: "configuration", deviceIds: [], observedAt: 6 },
        { networkId: "site-b", source: "monitor", kind: "node", deviceIds: ["other"], observedAt: 10 },
      ],
    });
    expect(timeline.samples.map((entry) => entry.observedAt)).toEqual([10, 20, 30])
    expect(timeline.incidents).toHaveLength(1)
    const [incident] = timeline.incidents
    expect(incident).toMatchObject({
      firstObservedAt: 10,
      lastObservedAt: 20,
      observedSpanMs: 10,
      ending: "observed-recovery",
      recoveryObservedAt: 30,
      deviceIds: ["node", "client"],
    });
    expect(incident?.relatedEvents.map(({ observedAt, kind, source, attribution }) =>
      [observedAt, kind, source, attribution]
    )).toEqual([
      [6, "configuration", "configuration", "temporal-only"],
      [10, "firmware", "monitor", "temporal-only"],
      [11, "client-association", "monitor", "temporal-only"],
      [25, "node", "monitor", "temporal-only"],
    ])
  });

  it("leaves recovery unknown after state changes or incomplete sampling", () => {
    const timeline = buildWanTimeline({
      ...input,
      samplingGaps: [
        { networkId: "site-a", origin: "synthetic", from: 32, to: 38 },
        { networkId: "site-b", origin: "synthetic", from: 10, to: 20 },
      ],
      samples: [
        sample(10, "degraded"),
        sample(20, "wan-unreachable"),
        sample(30, "wan-unreachable"),
        sample(40, "healthy"),
        sample(50, "dns-only"),
        sample(60, "insufficient-data"),
        sample(70, "cloud-only"),
      ],
    });
    expect(timeline.incidents.map(({ ending, observedSpanMs, recoveryObservedAt }) =>
      [ending, observedSpanMs, recoveryObservedAt]
    )).toEqual([
      ["state-change", 0, null],
      ["sampling-gap", 10, null],
      ["sampling-gap", 0, null],
      ["sampling-gap", 0, null],
    ])
    expect(timeline.gaps).toEqual([
      { from: 32, to: 38, reason: "lifecycle-gap" },
      { from: 60, to: 60, reason: "insufficient-data" },
      { from: 70, to: 100, reason: "missing-samples" },
    ])
    expect(buildWanTimeline(input).gaps).toEqual([{ from: 0, to: 100, reason: "missing-samples" }])
  });
  it("drops samples inside lifecycle gaps and resolves duplicate slots conservatively", () => {
    const samples = [sample(10, "degraded"), sample(10, "degraded"), sample(20, "healthy"),
      sample(29, "degraded"), sample(30, "degraded"), sample(40, "healthy"), sample(40, "degraded"),
      sample(45, "healthy")]
    const options = {
      ...input,
      samplingGaps: [{ networkId: "site-a", origin: "synthetic" as const, from: 20, to: 30 }],
    }
    const timeline = buildWanTimeline({ ...options, samples });
    expect(timeline.samples.map(({ observedAt, state }) => [observedAt, state])).toEqual([
      [10, "degraded"], [30, "degraded"], [40, "insufficient-data"], [45, "healthy"],
    ])
    expect(timeline.incidents.map(({ ending }) => ending)).toEqual(["sampling-gap", "sampling-gap"])
    expect(buildWanTimeline({ ...options, samples: [...samples].reverse() })).toEqual(timeline)
  });

});

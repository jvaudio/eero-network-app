import { describe, expect, it, vi } from "vitest";
import {
  createWanProbeSampler,
  WAN_PROBE_LIMITS,
  type WanProbeConfig,
  type WanProbeTransport,
  type WanQualitySample,
} from "./quality";
import { buildWanEvidenceReport } from "./report";
import { buildWanTimeline, type WanTimelineInput } from "./timeline";

const slot = WAN_PROBE_LIMITS.cadenceMs;
const start = Date.UTC(2026, 11, 4);
const config = {
  networkId: "fixture-office",
  origin: "synthetic",
  targets: [
    { target: "gateway", targetId: "fixture-gateway" },
    { target: "external", targetId: "fixture-path-a" },
    { target: "external", targetId: "fixture-path-b" },
    { target: "dns", targetId: "fixture-resolver" },
    { target: "eero-cloud", targetId: "fixture-cloud" },
  ],
} as const satisfies WanProbeConfig;

async function collectFixture(): Promise<WanQualitySample[]> {
  let phase = 0;
  const attempts = new Map<string, number>();
  const transport: WanProbeTransport = async ({ target, targetId }) => {
    const attempt = (attempts.get(targetId) ?? 0) + 1;
    attempts.set(targetId, attempt);
    if (target === "external" && phase === 1 && attempt === 2) return { outcome: "no-reply" };
    if (targetId === "fixture-path-a" && phase === 4) return { outcome: "no-reply" };
    return { outcome: "reply", latencyMs: target === "external" ? 25 : 8 };
  };
  const collect = createWanProbeSampler(config, transport);
  const history: WanQualitySample[] = [];
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    for (phase = 0; phase < 6; phase++) {
      if (phase > 0) await vi.advanceTimersByTimeAsync(slot);
      if (phase === 2) continue;
      attempts.clear();
      const sample = await collect(start + phase * slot);
      if (!sample) throw new Error(`Fixture missed scheduled slot ${phase}`);
      history.push(sample);
    }
  } finally {
    vi.useRealTimers();
  }
  return history;
}

describe("WAN diagnostic evidence from sampled history", () => {
  it("carries packet-loss-like degradation, uncertainty, and observed recovery from probes to export", async () => {
    const history = await collectFixture();
    const input: WanTimelineInput = {
      networkId: config.networkId,
      origin: config.origin,
      from: start,
      to: start + 6 * slot,
      maxSampleGapMs: slot + 5_000,
      correlationWindowMs: 5_000,
      samples: [...history, { ...history[0]!, networkId: "another-fixture-site", observedAt: start + 2 * slot }],
      events: [
        { networkId: config.networkId, kind: "client-association", source: "synthetic", observedAt: start + slot, deviceIds: ["fixture-client"] },
        { networkId: "another-fixture-site", kind: "firmware", source: "synthetic", observedAt: start + slot, deviceIds: ["other-client"] },
      ],
    };
    const timeline = buildWanTimeline(input);
    expect(timeline.samples.map(({ state }) => state)).toEqual(["healthy", "degraded", "healthy", "target-only", "healthy"]);
    expect(timeline.incidents).toMatchObject([
      { state: "degraded", previousHealthyObservedAt: start, ending: "sampling-gap", recoveryObservedAt: null, deviceIds: ["fixture-client"] },
      { state: "target-only", previousHealthyObservedAt: start + 3 * slot, ending: "observed-recovery", recoveryObservedAt: start + 5 * slot, deviceIds: [] },
    ]);
    expect(timeline.incidents[0]?.relatedEvents[0]?.attribution).toBe("temporal-only");

    const report = buildWanEvidenceReport(input);
    expect(report.targetSummaries.find((target) => target.target === "external")).toMatchObject({
      attempted: 30, received: 25, lossPercent: (5 / 30) * 100,
    });
    expect(report.gaps).toHaveLength(1);
    expect(report.incidents[0]?.recoveryObservedAt).toBeNull();
    expect(report.incidents[1]?.recoveryObservedAt).toBe(new Date(start + 5 * slot).toISOString());
    expect(JSON.stringify(report)).not.toMatch(/fixture-|other-client/);
  });
});

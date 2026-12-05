import type { WanProbeTarget } from "./quality";
import { buildWanTimeline, type WanTimelineInput } from "./timeline";

export type WanSpeedSample = {
  networkId: string;
  observedAt: number;
  viewpoint: "synthetic" | "eero-gateway";
  source: "synthetic" | "eero-cloud";
  downloadMbps: number | null;
  uploadMbps: number | null;
};

export type WanSpeedPlan = {
  networkId: string;
  source: "subscriber-entered" | "synthetic";
  effectiveFrom: number;
  effectiveTo?: number;
  downloadMbps: number | null;
  uploadMbps: number | null;
};

const targetKinds: WanProbeTarget[] = ["gateway", "external", "dns", "eero-cloud"];

function summarize(values: readonly number[]) {
  if (values.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
    sum += value;
  }
  return { count: values.length, min, max, mean: sum / values.length };
}

function isMeasurement(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

function isoTime(epochMs: number) {
  return new Date(epochMs).toISOString();
}

export function buildWanEvidenceReport(input: WanTimelineInput & {
  speedSamples?: readonly WanSpeedSample[]
  speedPlan?: WanSpeedPlan
}) {
  const timeline = buildWanTimeline(input);
  const { networkId, from, to, origin } = timeline;
  const source = origin === "synthetic" ? "synthetic" : "eero-cloud";
  const viewpoint = origin === "synthetic" ? "synthetic" : "eero-gateway";
  const speedSamples = (input.speedSamples ?? []).filter((sample) =>
    sample.networkId === networkId && sample.viewpoint === viewpoint && sample.source === source &&
    sample.observedAt >= from && sample.observedAt < to
  );
  const candidate = input.speedPlan;
  const expectedPlanSource = origin === "synthetic" ? "synthetic" : "subscriber-entered";
  const plan = candidate?.networkId === networkId && candidate.source === expectedPlanSource
    ? candidate
    : undefined;
  const compareSpeed = (direction: "downloadMbps" | "uploadMbps") => {
    const reference = plan?.[direction]
    const measurements = speedSamples.map((sample) => sample[direction]).filter(isMeasurement);
    const measurementSummary = summarize(measurements);
    if (!plan || reference === undefined || !isMeasurement(reference) || reference === 0) {
      return { measurements: measurementSummary, planComparison: null };
    }
    const comparable = speedSamples.filter((sample) =>
      sample.observedAt >= plan.effectiveFrom &&
      (plan.effectiveTo === undefined || sample.observedAt < plan.effectiveTo)
    ).map((sample) => sample[direction]).filter(isMeasurement);
    const comparableSummary = summarize(comparable);
    return {
      measurements: measurementSummary,
      planComparison: {
        planSource: expectedPlanSource,
        advertisedMbps: reference,
        measurements: comparableSummary,
        meanPercentOfPlan: comparableSummary && (comparableSummary.mean / reference) * 100,
      },
    };
  };

  return {
    schemaVersion: 1,
    redaction: "site, target and device identifiers and free text omitted",
    timezone: "UTC",
    probeViewpoint: origin,
    units: { timestamp: "ISO 8601", latency: "ms", jitter: "ms", span: "ms", loss: "percent", throughput: "Mbps" },
    window: { from: isoTime(from), to: isoTime(to), maxSampleGapMs: input.maxSampleGapMs },
    qualitySampleCount: timeline.samples.length,
    targetSummaries: targetKinds.map((kind) => {
      const targets = timeline.samples.flatMap((sample) => sample.targets).filter((target) =>
        target.target === kind && Number.isSafeInteger(target.attempted) &&
        Number.isSafeInteger(target.received) && target.attempted > 0 &&
        target.received >= 0 && target.received <= target.attempted
      );
      const attempted = targets.reduce((total, target) => total + target.attempted, 0);
      const received = targets.reduce((total, target) => total + target.received, 0);
      // A limited batch still provides observed counts and timings, but
      // cannot support a full-batch loss estimate.
      const complete = targets.filter((target) => !target.limitation);
      const completeAttempts = complete.reduce((total, target) => total + target.attempted, 0);
      const completeLosses = complete.reduce((total, target) => total + target.attempted - target.received, 0);
      const successful = targets.filter((target) => target.received > 0);
      return {
        target: kind,
        attempted,
        received,
        lossPercent: completeAttempts > 0 ? (completeLosses / completeAttempts) * 100 : null,
        latency: summarize(successful.map((target) => target.latencyMs).filter(isMeasurement)),
        jitter: summarize(successful.map((target) => target.jitterMs).filter(isMeasurement)),
      }
    }),
    gaps: timeline.gaps.map((gap) => ({
      from: isoTime(gap.from),
      to: isoTime(gap.to),
      reason: gap.reason,
    })),
    incidents: timeline.incidents.map((incident) => ({
      state: incident.state,
      previousHealthyObservedAt: incident.previousHealthyObservedAt === null ? null : isoTime(incident.previousHealthyObservedAt),
      firstObservedAt: isoTime(incident.firstObservedAt),
      lastObservedAt: isoTime(incident.lastObservedAt),
      observedSpanMs: incident.observedSpanMs,
      ending: incident.ending,
      recoveryObservedAt: incident.recoveryObservedAt === null ? null : isoTime(incident.recoveryObservedAt),
    })),
    speed: {
      measurementSource: source,
      viewpoint,
      download: compareSpeed("downloadMbps"),
      upload: compareSpeed("uploadMbps"),
    },
  }
}

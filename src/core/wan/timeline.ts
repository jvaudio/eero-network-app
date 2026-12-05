import { WAN_PROBE_ORIGINS, WAN_QUALITY_STATES, type WanProbeOrigin, type WanQualitySample, type WanQualityState } from "./quality";

export type WanTimelineEvent = {
  networkId: string;
  observedAt: number;
  /** Previous observed state when the change time is only bounded by readings. */
  previousObservedAt?: number;
  source: "monitor" | "configuration" | "synthetic";
  kind: "node" | "client-association" | "firmware" | "configuration";
  deviceIds: readonly string[];
  summary?: string;
};

export type WanSamplingGap = {
  networkId: string;
  origin: WanProbeOrigin;
  from: number;
  to: number;
  reason?: "binding-unavailable";
};

export type WanTimelineInput = {
  networkId: string;
  origin: WanProbeOrigin;
  from: number;
  to: number;
  maxSampleGapMs: number;
  correlationWindowMs: number;
  samples: readonly WanQualitySample[];
  events: readonly WanTimelineEvent[];
  samplingGaps?: readonly WanSamplingGap[];
};

export type WanIncident = {
  state: Exclude<WanQualityState, "healthy" | "insufficient-data">;
  previousHealthyObservedAt: number | null;
  firstObservedAt: number;
  lastObservedAt: number;
  observedSpanMs: number;
  ending: "observed-recovery" | "state-change" | "sampling-gap" | "end-of-history";
  recoveryObservedAt: number | null;
  relatedEvents: (WanTimelineEvent & { attribution: "temporal-only" })[];
  deviceIds: string[];
};

export function buildWanTimeline(input: WanTimelineInput) {
  const { networkId, origin, from, to, maxSampleGapMs, correlationWindowMs } = input;
  if (!WAN_PROBE_ORIGINS.includes(origin) ||
      ![from, to, maxSampleGapMs, correlationWindowMs].every(Number.isSafeInteger) ||
      from > to || maxSampleGapMs <= 0 || correlationWindowMs < 0 ||
      Math.abs(from) > 8.64e15 || Math.abs(to) > 8.64e15) {
    throw new RangeError("Invalid WAN timeline window or sampling policy");
  }
  const inWindow = (time: number) => Number.isSafeInteger(time) && time >= from && time < to;
  const events = input.events.filter(
    (event) => event.networkId === networkId && inWindow(event.observedAt)
  ).sort((a, b) => a.observedAt - b.observedAt);
  const gaps: { from: number; to: number; reason: "missing-samples" | "insufficient-data" | "lifecycle-gap" | "binding-unavailable" | "cloud-dns-unavailable" }[] = [];
  const lifecycleGaps = (input.samplingGaps ?? [])
    .filter((gap) => gap.networkId === networkId && gap.origin === origin &&
      Number.isFinite(gap.from) && Number.isFinite(gap.to))
    .map((gap) => ({ from: Math.max(from, gap.from), to: Math.min(to, gap.to), bindingUnavailable: gap.reason === "binding-unavailable" }))
    .filter((gap) => gap.from < gap.to)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  for (const gap of lifecycleGaps) gaps.push({
    from: gap.from, to: gap.to, reason: gap.bindingUnavailable ? "binding-unavailable" : "lifecycle-gap",
  });
  const hasLifecycleGap = (start: number, end: number) =>
    lifecycleGaps.some((gap) => gap.from < end && gap.to > start);
  function addMissingCoverage(start: number, end: number, minimum: number) {
    let cursor = start;
    for (const gap of lifecycleGaps) {
      if (gap.from >= end) break;
      if (gap.to <= cursor) continue;
      if (gap.from - cursor > minimum) gaps.push({ from: cursor, to: gap.from, reason: "missing-samples" });
      cursor = gap.to;
    }
    if (end - cursor > minimum) gaps.push({ from: cursor, to: end, reason: "missing-samples" });
  }
  // A lifecycle gap takes precedence over any samples in its half-open window.
  // Conflicting observations for one scheduled slot do not establish a state or metrics.
  const slots = new Map<number, { sample: WanQualitySample; signature: string }>();
  for (const sample of input.samples) {
    const at = sample.observedAt;
    if (sample.networkId !== networkId || sample.origin !== origin || !inWindow(at) ||
        lifecycleGaps.some((gap) => gap.from <= at && at < gap.to)) continue;
    const readings = sample.targets.map((target) => JSON.stringify([
      target.target, target.targetId, target.attempted, target.received, target.latencyMs, target.jitterMs, target.limitation,
    ])).sort();
    const signature = JSON.stringify([sample.state, readings]);
    const slot = slots.get(at);
    const insufficient: WanQualitySample = { networkId, origin, observedAt: at, state: "insufficient-data", targets: [] };
    if (!slot) {
      slots.set(at, { sample: WAN_QUALITY_STATES.includes(sample.state) ? sample : insufficient, signature });
    } else if (slot.signature !== signature) {
      slot.sample = insufficient;
    }
  }
  const samples = [...slots.values()].map((slot) => slot.sample)
    .sort((a, b) => a.observedAt - b.observedAt);
  const incidents: WanIncident[] = [];
  let previousAt = from;
  let previousState: WanQualityState | undefined;
  let active: WanIncident | undefined;

  for (const sample of samples) {
    const at = sample.observedAt;
    const missedSamples = at - previousAt > maxSampleGapMs;
    const interrupted = missedSamples || hasLifecycleGap(previousAt, at);
    if (missedSamples) {
      addMissingCoverage(previousAt, at, maxSampleGapMs);
    }
    const previousHealthyObservedAt = !interrupted && previousState === "healthy" ? previousAt : null;
    previousAt = at;
    previousState = sample.state;
    if (sample.state === "insufficient-data") {
      const reason = sample.targets.some((target) => target.limitation === "cloud-dns-unavailable")
        ? "cloud-dns-unavailable" : "insufficient-data";
      gaps.push({ from: at, to: at, reason });
    }
    if (active && (interrupted || sample.state !== active.state)) {
      if (interrupted || sample.state === "insufficient-data") {
        active.ending = "sampling-gap";
      } else if (sample.state === "healthy") {
        active.ending = "observed-recovery";
        active.recoveryObservedAt = at;
      } else {
        active.ending = "state-change";
      }
      active = undefined;
    }
    if (sample.state === "healthy" || sample.state === "insufficient-data") continue;
    if (active) {
      active.lastObservedAt = at;
      active.observedSpanMs = at - active.firstObservedAt;
    } else {
      active = {
        state: sample.state,
        previousHealthyObservedAt,
        firstObservedAt: at,
        lastObservedAt: at,
        observedSpanMs: 0,
        ending: "end-of-history",
        recoveryObservedAt: null,
        relatedEvents: [],
        deviceIds: [],
      }
      incidents.push(active)
    }
  }
  if (from < to && (samples.length === 0 || to - previousAt > maxSampleGapMs)) {
    addMissingCoverage(previousAt, to, samples.length === 0 ? 0 : maxSampleGapMs);
    if (active) active.ending = "sampling-gap"
  }
  if (active && hasLifecycleGap(previousAt, to)) active.ending = "sampling-gap";
  gaps.sort((a, b) => a.from - b.from || a.to - b.to);
  for (const incident of incidents) {
    incident.relatedEvents = events.filter((event) =>
      event.observedAt >= incident.firstObservedAt - correlationWindowMs &&
      event.observedAt <= (incident.recoveryObservedAt ?? incident.lastObservedAt) + correlationWindowMs
    ).map((event) => ({ ...event, attribution: "temporal-only" }));
    incident.deviceIds = [...new Set(incident.relatedEvents.flatMap((event) => event.deviceIds))];
  }
  return { networkId, origin, from, to, samples, events, gaps, incidents };
}

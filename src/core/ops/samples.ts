import { alertMetrics, type AlertMeasurement, type AlertMetric } from "./alerts";
import type { WanTargetLimitation } from "../wan/quality";

interface WanAlertTarget {
  target: "gateway" | "external" | "dns" | "eero-cloud";
  targetId?: string;
  attempted: number;
  received: number;
  latencyMs: number | null;
  jitterMs: number | null;
  limitation?: WanTargetLimitation;
}

interface WanAlertSample {
  networkId: string;
  observedAt: number;
  origin?: string;
  targets: readonly WanAlertTarget[];
}

interface WanAlertHistory {
  networkId?: string;
  samples: readonly WanAlertSample[];
  samplingGaps?: readonly { networkId: string; origin?: string; from: number; to: number }[];
  origin?: string;
  from?: number;
  to?: number;
}

const isEpoch = (at: number): boolean => Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15;
const duration = (value: number | null): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const maxDuration = (left: number | null, right: number | null): number | null =>
  duration(left) && duration(right) ? Math.max(left, right) : null;

function hasCounts(target: WanAlertTarget): boolean {
  return !target.limitation && Number.isSafeInteger(target.attempted) && target.attempted > 0 &&
    Number.isSafeInteger(target.received) && target.received >= 0 && target.received <= target.attempted;
}

function reachability(targets: readonly WanAlertTarget[], role: WanAlertTarget["target"]): number | null {
  const matches = targets.filter((target) => target.target === role);
  const target = matches[0];
  return target && matches.length === 1 && hasCounts(target) ? Number(target.received === 0) : null;
}

function externalMeasurements(targets: readonly WanAlertTarget[]): Pick<
  Record<AlertMetric, number | null>, "latencyMs" | "jitterMs" | "lossPercent"
> {
  const unavailable = { latencyMs: null, jitterMs: null, lossPercent: null };
  const external = targets.filter((target) => target.target === "external");
  const [first, second] = external;
  // WAN sampling schedules two external endpoints. A single endpoint can
  // fail independently and cannot establish WAN-wide loss or recovery.
  if (!first || !second || external.length !== 2 || !external.every(hasCounts) ||
      external.some(({ targetId }) => targetId !== undefined && !targetId.trim()) ||
      (first.targetId !== undefined && first.targetId === second.targetId)) return unavailable;

  const attempts = first.attempted + second.attempted;
  const replies = first.received + second.received;
  // Weight loss by attempted packets. Use the slower endpoint's latency and
  // higher jitter only when both endpoints returned enough replies to measure.
  const repliesPerTarget = Math.min(first.received, second.received);
  const latencyMs = repliesPerTarget >= 1 ? maxDuration(first.latencyMs, second.latencyMs) : null;
  const jitterMs = repliesPerTarget >= 2 ? maxDuration(first.jitterMs, second.jitterMs) : null;
  const lossPercent = Number.isSafeInteger(attempts) ? (attempts - replies) / attempts * 100 : null;
  return { latencyMs, jitterMs, lossPercent };
}

function unknown(siteId: string, at: number): AlertMeasurement[] {
  return alertMetrics.map((metric) => ({ siteId, at, metric, value: null }));
}

export function projectWanMeasurements(siteId: string, sample: WanAlertSample): AlertMeasurement[] {
  if (sample.networkId !== siteId || !isEpoch(sample.observedAt)) return [];
  const values: Record<AlertMetric, number | null> = {
    ...externalMeasurements(sample.targets),
    dnsFailure: reachability(sample.targets, "dns"),
    eeroUnreachable: reachability(sample.targets, "eero-cloud"),
    gatewayUnreachable: reachability(sample.targets, "gateway"),
  };
  return alertMetrics.map((metric) => ({ siteId, metric, at: sample.observedAt, value: values[metric] }));
}

export function projectWanAlertMeasurements(siteId: string, history: WanAlertHistory): AlertMeasurement[] {
  if (history.networkId !== undefined && history.networkId !== siteId) return [];
  const from = history.from ?? 0;
  const to = history.to ?? Infinity;
  if (!isEpoch(from) || (history.to !== undefined && !isEpoch(to)) || from >= to) return [];
  const gaps = (history.samplingGaps ?? [])
    .filter((gap) => gap.networkId === siteId && (history.origin === undefined || gap.origin === history.origin) &&
      isEpoch(gap.from) && isEpoch(gap.to))
    .map((gap) => ({ from: Math.max(from, gap.from), to: Math.min(to, gap.to) }))
    .filter((gap) => gap.from < gap.to);
  const slots = new Map<number, AlertMeasurement[]>();
  for (const sample of history.samples) {
    const at = sample.observedAt;
    if (at < from || at >= to || (history.origin !== undefined && sample.origin !== history.origin) ||
        gaps.some((gap) => at >= gap.from && at < gap.to)) continue;
    const measurements = projectWanMeasurements(siteId, sample);
    if (!measurements.length) continue;
    const prior = slots.get(at);
    // A conflicting duplicate scheduled slot cannot prove continuity.
    if (prior?.some((entry, index) => entry.value !== measurements[index]?.value)) {
      slots.set(at, unknown(siteId, at));
    } else if (!prior) {
      slots.set(at, measurements);
    }
  }
  for (const gap of gaps) slots.set(gap.from, unknown(siteId, gap.from));
  return [...slots.entries()].sort(([left], [right]) => left - right).flatMap(([, measurements]) => measurements);
}

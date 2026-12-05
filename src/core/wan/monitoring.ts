import { z } from "zod";
import { MONITORING_INTERVAL_MS } from "../monitoring/source";
import {
  DEVICE_ASSOCIATION_FEED,
  type DeviceAssociation,
  type DeviceAssociationObservation,
  type MonitoringObservation,
  type MonitoringPartition,
  type MonitoringSource,
} from "../monitoring/types";
import { assessWanQuality, WAN_PROBE_LIMITS, type WanQualitySample } from "./quality";
import { nodeTimelineEvents } from "./nodeEvents";
import type { WanSpeedSample } from "./report";
import { buildWanTimeline, type WanTimelineEvent, type WanTimelineInput } from "./timeline";

export const WAN_QUALITY_FEED = "wan-quality";
export const FIXTURE_WAN_VIEWPOINT = "fixture-wan";
export const WAN_PROBE_VIEWPOINT_PREFERENCE = "wanProbeViewpoint";

type ProbeKind = Extract<MonitoringSource["kind"], "host" | "demo" | "fake">;
type ProbeSource = { kind: ProbeKind; viewpoint: string };
type Window = Pick<WanTimelineInput, "networkId" | "from" | "to" | "maxSampleGapMs" | "correlationWindowMs">;
type Period = { from: number; to: number; bindingUnavailable: boolean; untilNextSample?: boolean };

const probeOrigin = (kind: ProbeKind): WanQualitySample["origin"] => kind === "host" ? "desktop-local" : "synthetic";
const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const identifier = z.string().refine((value) => value.trim() === value && value.length > 0);
const measurement = z.number().nonnegative().nullable();
const target = z.object({
  target: z.enum(["gateway", "external", "dns", "eero-cloud"]),
  targetId: identifier,
  attempted: z.int().min(0).max(WAN_PROBE_LIMITS.attempts),
  received: z.int().min(0).max(WAN_PROBE_LIMITS.attempts),
  latencyMs: measurement,
  jitterMs: measurement,
  limitation: z.literal("cloud-dns-unavailable").optional(),
}).refine(({ attempted, received, latencyMs, jitterMs }) =>
  received <= attempted && (received === 0) === (latencyMs === null) && (received < 2) === (jitterMs === null))
  .refine(({ target, attempted, limitation }) =>
    !limitation || (target === "eero-cloud" && attempted < WAN_PROBE_LIMITS.attempts));
const targets = z.array(target).max(WAN_PROBE_LIMITS.targets).refine((readings) => {
  return new Set(readings.map(({ targetId }) => targetId)).size === readings.length &&
    readings.every(({ target }) => readings.filter((entry) => entry.target === target).length <= (target === "external" ? 2 : 1));
});

const associationLink = {
  eeroId: identifier.nullable(),
  band: z.enum(["2.4", "5", "6", "wired"]).nullable(),
  rssiDbm: z.number().nullable(),
  rxMbps: measurement,
  txMbps: measurement,
};
const noLink = { eeroId: z.null(), band: z.null(), rssiDbm: z.null(), rxMbps: z.null(), txMbps: z.null() };
const associations = z.object({
  scope: z.literal("watched"),
  devices: z.array(z.union([
    z.object({ deviceId: identifier, inventory: z.literal("absent"), connected: z.null(), ...noLink }),
    z.object({ deviceId: identifier, inventory: z.literal("observed"), connected: z.literal(false), ...noLink }),
    z.object({ deviceId: identifier, inventory: z.literal("observed"), connected: z.literal(true), ...associationLink }),
  ])),
}).refine(({ devices }) => new Set(devices.map(({ deviceId }) => deviceId)).size === devices.length);

const speed = z.object({ downMbps: measurement, upMbps: measurement })
  .refine(({ downMbps, upMbps }) => downMbps !== null || upMbps !== null);

/** Encode a timed result for a collector that has already verified its site and viewpoint binding. */
export function encodeWanMonitoringObservation(
  sample: WanQualitySample,
  source: ProbeSource,
  collectedAt: number,
): MonitoringObservation {
  if (sample.origin !== probeOrigin(source.kind) ||
      !identifier.safeParse(source.viewpoint).success || !identifier.safeParse(sample.networkId).success ||
      !timestamp(sample.observedAt) || !timestamp(collectedAt) || collectedAt < sample.observedAt) {
    throw new RangeError("Invalid WAN observation scope or time");
  }

  // Preserve identity within the sample without storing resolver addresses or endpoint labels.
  const parsed = targets.parse(sample.targets);
  const orderedIds = parsed.map(({ targetId }) => targetId).sort();
  const readings = parsed.map((reading) => ({
    ...reading,
    targetId: String(orderedIds.indexOf(reading.targetId) + 1),
  }));
  return {
    id: `${WAN_QUALITY_FEED}:${source.kind}:${source.viewpoint}:${sample.observedAt}`,
    kind: WAN_QUALITY_FEED,
    observedAt: sample.observedAt,
    collectedAt,
    source: { kind: source.kind, viewpoint: source.viewpoint },
    freshness: { state: "historical" },
    data: { networkId: sample.networkId, targets: readings },
  };
}

function scopedGaps(rows: MonitoringObservation[], feed: string, source: MonitoringSource): Period[] {
  return rows.flatMap((row) => {
    const { feed: scope, deviceId, from, to } = row.data;
    if (row.kind !== "gap" || deviceId != null || !timestamp(from) || !timestamp(to) || from >= to) return [];
    const fromLifecycle = row.source.kind === "local" && row.source.viewpoint === undefined;
    const fromSource = row.source.kind === source.kind &&
      (row.source.viewpoint === undefined || row.source.viewpoint === source.viewpoint);
    return (fromLifecycle && scope == null) || (scope === feed && (fromLifecycle || fromSource))
      ? [{
        from, to, bindingUnavailable: scope === WAN_QUALITY_FEED && row.data.lostBinding === true,
        untilNextSample: scope === WAN_QUALITY_FEED && fromSource && source.kind === "host" && to === from + 1,
      }] : [];
  });
}

function associationEvents(rows: MonitoringObservation[], window: Window, source: MonitoringSource) {
  const gaps = scopedGaps(rows, DEVICE_ASSOCIATION_FEED, source);
  const snapshots = rows.filter((row) => row.kind === DEVICE_ASSOCIATION_FEED &&
    row.source.kind === source.kind && row.source.viewpoint === source.viewpoint)
    .sort((left, right) => left.observedAt - right.observedAt);
  const events: WanTimelineEvent[] = [];
  let previous: DeviceAssociationObservation | undefined;
  for (const [index, row] of snapshots.entries()) {
    const at = row.observedAt;
    const expiresAt = (row.freshness.state === "current" || row.freshness.state === "stale")
      ? row.freshness.expiresAt : undefined;
    const parsed = associations.safeParse(row.data);
    const ambiguous = snapshots[index - 1]?.observedAt === at || snapshots[index + 1]?.observedAt === at;
    if (ambiguous || !parsed.success || !timestamp(expiresAt) || at >= expiresAt ||
        gaps.some((gap) => gap.from <= at && at < gap.to)) {
      previous = undefined;
      continue;
    }
    const snapshot: DeviceAssociationObservation = { ...row, kind: DEVICE_ASSOCIATION_FEED, data: parsed.data };
    const previousAt = previous?.observedAt;
    if (previous && previousAt !== undefined && at >= window.from &&
        (previous.freshness.state === "current" || previous.freshness.state === "stale") &&
        previous.freshness.expiresAt >= at &&
        !gaps.some((gap) => gap.from <= at && gap.to > previousAt)) {
      const priorDevices = new Map<string, DeviceAssociation>(
        previous.data.devices.map((device) => [device.deviceId, device]),
      );
      for (const device of snapshot.data.devices) {
        const before = priorDevices.get(device.deviceId);
        if (!before?.connected || !device.connected || !before.eeroId || !device.eeroId || before.eeroId === device.eeroId) continue;
        events.push({
          networkId: window.networkId,
          observedAt: at,
          previousObservedAt: previousAt,
          source: source.kind === "eero-cloud" ? "monitor" : "synthetic",
          kind: "client-association",
          deviceIds: [device.deviceId, before.eeroId, device.eeroId],
          summary: "Watched client changed eero between inventory observations",
        });
      }
    }
    previous = snapshot;
  }
  return events;
}

/** Project the selected desktop viewpoint through the same sample and gap reader as ISP evidence. */
export function desktopReachabilityObservations(partition: MonitoringPartition, networkId: string, now: number, selected: string): MonitoringObservation[] {
  const viewpoint = identifier.safeParse(selected);
  if (!viewpoint.success) return [];
  const source = { kind: "host", viewpoint: viewpoint.data } as const;
  const observations = partition.observations.filter((row) => row.collectedAt <= now &&
    (row.kind === WAN_QUALITY_FEED || row.kind === "gap"));
  const earliest = observations.find((row) => row.source.kind === source.kind &&
    row.source.viewpoint === source.viewpoint && row.data.networkId === networkId &&
    (row.kind === WAN_QUALITY_FEED || row.data.feed === WAN_QUALITY_FEED));
  if (!earliest) return [];
  const from = Math.min(now, earliest.observedAt);
  const cadence = MONITORING_INTERVAL_MS * 1.5;
  const history = readWanMonitoringHistory({
    observations, preferences: { ...partition.preferences, [WAN_PROBE_VIEWPOINT_PREFERENCE]: selected },
  }, {
    networkId, from, to: now + 1, maxSampleGapMs: cadence, correlationWindowMs: 0,
  }, "host");

  function signal(reading: WanQualitySample["targets"][number] | undefined) {
    if (!reading || reading.limitation || reading.attempted === 0) return "unknown";
    return reading.received > 0 ? "up" : "down";
  }

  const reachability = buildWanTimeline(history).samples.map((sample): MonitoringObservation => {
    const { observedAt, targets } = sample;
    const external = targets.filter(({ target }) => target === "external").map(signal);
    const wan = external.includes("up") ? "up" :
      external.length === 2 && external.every((state) => state === "down") ? "down" : "unknown";
    return {
      id: `reachability:${viewpoint.data}:${observedAt}`,
      source, observedAt, kind: "reachability", collectedAt: observedAt,
      freshness: { state: "current", expiresAt: observedAt + cadence },
      data: {
        gateway: signal(targets.find(({ target }) => target === "gateway")),
        wan,
        cloud: signal(targets.find(({ target }) => target === "eero-cloud")),
      },
    };
  });
  const gaps = history.samplingGaps?.flatMap((gap): MonitoringObservation[] => {
    const start = Math.max(from, gap.from);
    const end = Math.min(now + 1, gap.to);
    return start < end ? [{
      id: `reachability-gap:${viewpoint.data}:${start}:${end}`,
      kind: "gap", source,
      observedAt: start, collectedAt: start,
      freshness: { state: "unavailable", reason: gap.reason ?? "coverage-gap" },
      data: { feed: "reachability", from: start, to: end },
    }] : [];
  }) ?? [];
  return [...reachability, ...gaps];
}

/** Read within the partition that the command engine already authorized for this network. */
export function readWanMonitoringHistory(
  partition: MonitoringPartition,
  window: Window,
  kind: ProbeKind,
): WanTimelineInput & { speedSamples: WanSpeedSample[] } {
  const { networkId, from, to } = window;
  const origin = probeOrigin(kind);
  const configured = partition.preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
  const hasBinding = typeof configured === "string" && configured.trim().length > 0;
  const viewpoint = identifier.safeParse(hasBinding || kind === "host" ? configured : FIXTURE_WAN_VIEWPOINT);
  const rows = partition.observations.filter((row) => timestamp(row.observedAt) && timestamp(row.collectedAt) &&
    (row.kind === "gap" ? row.observedAt <= to : row.observedAt < to) && row.collectedAt <= to && (row.data.networkId === undefined || row.data.networkId === networkId));
  const speedKind = kind === "host" ? "eero-cloud" : kind;
  const speedSamples = rows.flatMap((row): WanSpeedSample[] => {
    if (row.kind !== "speed" || row.source.kind !== speedKind || row.source.viewpoint !== undefined ||
        row.observedAt < from || row.freshness.state === "unavailable") return [];
    const parsed = speed.safeParse(row.data);
    return parsed.success ? [{
      networkId, observedAt: row.observedAt,
      viewpoint: origin === "synthetic" ? "synthetic" : "eero-gateway",
      source: origin === "synthetic" ? "synthetic" : "eero-cloud",
      downloadMbps: parsed.data.downMbps, uploadMbps: parsed.data.upMbps,
    }] : [];
  });
  const provider = { kind: speedKind, viewpoint: "eero-cloud" } as const;
  const events = [...associationEvents(rows, window, provider), ...nodeTimelineEvents(rows, window, provider)];
  const probeSource = viewpoint.success ? { kind, viewpoint: viewpoint.data } : undefined;
  const samples = probeSource ? rows.flatMap((row) => {
    if (row.kind !== WAN_QUALITY_FEED || row.source.kind !== kind || row.source.viewpoint !== probeSource.viewpoint ||
        row.data.networkId !== networkId || row.collectedAt < row.observedAt ||
        row.freshness.state === "unavailable") return [];
    const parsed = targets.safeParse(row.data.targets);
    return parsed.success ? [assessWanQuality({ networkId, origin, observedAt: row.observedAt, targets: parsed.data })] : [];
  }) : [];
  const periods = scopedGaps(rows, WAN_QUALITY_FEED, probeSource ?? { kind }).sort((a, b) => a.from - b.from);
  const sampleTimes = samples.map(({ observedAt }) => observedAt).sort((a, b) => a - b);
  let next = 0;
  const samplingGaps = periods.map((gap, index) => {
    while ((sampleTimes[next] ?? Infinity) <= gap.from) next++;
    return {
      from: gap.from,
      to: gap.untilNextSample ? Math.max(gap.to, Math.min(sampleTimes[next] ?? to, periods[index + 1]?.from ?? to)) : gap.to,
      networkId, origin, ...(gap.bindingUnavailable ? { reason: "binding-unavailable" as const } : {}),
    };
  });
  return { ...window, origin, samples: samples.filter(({ observedAt }) => observedAt >= from), samplingGaps, events, speedSamples };
}

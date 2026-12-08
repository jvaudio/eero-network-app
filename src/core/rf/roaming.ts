import type { Band, Id } from "../model";

export type RoamingProvenance = "synthetic" | "demo" | "fake" | "provider-snapshot" | "collector";

type CollectorRecord = {
  networkId: Id;
  provenance: RoamingProvenance;
};

export type RoamingObservation = CollectorRecord & {
  kind: "observation";
  /** Collector timestamp in epoch milliseconds. */
  atMs: number;
  deviceId: Id;
  /** Missing means the poll contains no usable status for the device. */
  status: "connected" | "offline" | "missing";
  /** The adapter supplies current association fields only. */
  apId: Id | null;
  band: Band | null;
  signalDbm: number | null;
  rxMbps: number | null;
  txMbps: number | null;
};

export type RoamingGap = CollectorRecord & {
  kind: "gap";
  /** Half-open interval in epoch milliseconds. */
  fromMs: number;
  toMs: number;
  reason: string;
  /** Omit for a network-wide collection failure. */
  deviceId?: Id;
};

export type RoamingRecord = RoamingObservation | RoamingGap;

export type RoamingEndpoint = Pick<
  RoamingObservation,
  "atMs" | "status" | "apId" | "band" | "signalDbm" | "rxMbps" | "txMbps" | "provenance"
>;

type HistoryInterval = {
  /** Transition bounds are snapshot times. For a collection failure, these are the reported gap bounds. */
  startMs: number | null;
  endMs: number;
  before: RoamingEndpoint | null;
  after: RoamingEndpoint | null;
  provenance: RoamingProvenance[];
};

export type RoamingHistoryEvent = HistoryInterval & (
  | { kind: "roam"; certainty: "inferred"; apChanged: boolean; bandChanged: boolean }
  /** Snapshot statuses were observed. The event time and cause are unknown. */
  | { kind: "offline" | "reconnect"; certainty: "observed" }
  | { kind: "gap"; certainty: "unknown"; reason: "collection-failed"; collectionReason: string }
  | {
      kind: "gap";
      certainty: "unknown";
      reason: "missing-status" | "cadence" | "conflicting-snapshots" | "source-changed";
    }
);

type AssociationSample = Omit<RoamingEndpoint, "status"> & { status: "connected" | "offline" };

export type AssociationTimelineEntry =
  | { kind: "sample"; sample: AssociationSample }
  | Extract<RoamingHistoryEvent, { kind: "gap" }>;

function endpoint(sample: RoamingObservation): RoamingEndpoint {
  const { atMs, status, provenance, band } = sample;
  const wireless = status === "connected" && band !== "wired";
  return {
    atMs, status, provenance,
    apId: wireless ? sample.apId : null,
    band: status === "connected" ? band : null,
    signalDbm: wireless ? sample.signalDbm : null,
    rxMbps: status === "connected" ? sample.rxMbps : null,
    txMbps: status === "connected" ? sample.txMbps : null,
  };
}

function differs(before: RoamingEndpoint, after: RoamingEndpoint): boolean {
  return before.status !== after.status || before.apId !== after.apId ||
    before.band !== after.band || before.signalDbm !== after.signalDbm ||
    before.rxMbps !== after.rxMbps || before.txMbps !== after.txMbps ||
    before.provenance !== after.provenance;
}

export function projectAssociationHistory(
  records: readonly RoamingRecord[],
  { networkId, deviceId, maxIntervalMs }: { networkId: Id; deviceId: Id; maxIntervalMs: number },
) {
  if (!Number.isFinite(maxIntervalMs) || maxIntervalMs <= 0) {
    throw new RangeError("maxIntervalMs must be finite and positive");
  }
  const byTimestamp = new Map<number, RoamingRecord[]>();
  for (const record of records) {
    if (record.networkId !== networkId) continue;
    if (record.deviceId !== deviceId && !(record.kind === "gap" && record.deviceId === undefined)) continue;
    const atMs = record.kind === "gap" ? record.fromMs : record.atMs;
    if (!Number.isFinite(atMs)) continue;
    if (record.kind === "gap" && (!Number.isFinite(record.toMs) || record.toMs <= atMs)) continue;
    const bucket = byTimestamp.get(atMs);
    if (bucket) bucket.push(record);
    else byTimestamp.set(atMs, [record]);
  }

  const history: RoamingHistoryEvent[] = [];
  const timeline: AssociationTimelineEntry[] = [];
  const addEvent = (event: RoamingHistoryEvent) => {
    history.push(event);
    if (event.kind === "gap") timeline.push(event);
  };
  let before: RoamingEndpoint | null = null;
  let gapUntilMs = -Infinity;
  for (const [endMs, bucket] of [...byTimestamp].sort(([a], [b]) => a - b)) {
    const reportedGaps = new Set<string>();
    for (const gap of bucket.filter(record => record.kind === "gap")
      .sort((a, b) => a.toMs - b.toMs || a.reason.localeCompare(b.reason) ||
        a.provenance.localeCompare(b.provenance))) {
      const id = JSON.stringify([gap.toMs, gap.reason, gap.provenance]);
      if (reportedGaps.has(id)) continue;
      reportedGaps.add(id);
      addEvent({
        kind: "gap", certainty: "unknown", reason: "collection-failed", collectionReason: gap.reason,
        startMs: gap.fromMs, endMs: gap.toMs, before: null, after: null, provenance: [gap.provenance],
      });
      gapUntilMs = Math.max(gapUntilMs, gap.toMs);
      before = null;
    }
    if (endMs < gapUntilMs) continue;

    const observations = bucket.filter(record => record.kind === "observation");
    const snapshots = observations.map(endpoint);
    const first = snapshots[0] ?? null;
    const conflict = first !== null && snapshots.some(snapshot => differs(first, snapshot));
    const after = conflict ? null : first;
    const provenance = new Set(bucket.map(record => record.provenance));
    if (before) provenance.add(before.provenance);
    const interval = { startMs: before?.atMs ?? null, endMs, before, after, provenance: [...provenance].sort() };

    if (conflict || after?.status === "missing") {
      const reason = conflict ? "conflicting-snapshots" : "missing-status";
      addEvent({ ...interval, kind: "gap", certainty: "unknown", reason });
      before = null;
      continue;
    }
    if (before && after) {
      if (endMs - before.atMs > maxIntervalMs || before.provenance !== after.provenance) {
        const reason = before.provenance === after.provenance ? "cadence" : "source-changed";
        addEvent({ ...interval, kind: "gap", certainty: "unknown", reason });
      } else if (before.status !== after.status) {
        const kind = after.status === "offline" ? "offline" : "reconnect";
        addEvent({ ...interval, kind, certainty: "observed" });
      } else if (after.status === "connected") {
        const bothPotentiallyWireless = before.band !== "wired" && after.band !== "wired";
        const apChanged = bothPotentiallyWireless && before.apId !== null && after.apId !== null &&
          before.apId !== after.apId;
        const bandChanged = bothPotentiallyWireless && before.band !== null && after.band !== null &&
          before.band !== after.band;
        if (apChanged || bandChanged) {
          addEvent({ ...interval, kind: "roam", certainty: "inferred", apChanged, bandChanged });
        }
      }
    }
    if (after) {
      // Wired association is useful on the map but has never been part of a roaming event.
      const wiredParent = observations[0]?.apId ?? null;
      const apId = after.band === "wired" ? (observations.every(({ apId }) => apId === wiredParent) ? wiredParent : null) : after.apId;
      timeline.push({ kind: "sample", sample: { ...after, status: after.status, apId } });
    }
    before = after;
  }
  return { history, timeline };
}

export function inferRoamingHistory(
  records: readonly RoamingRecord[], scope: Parameters<typeof projectAssociationHistory>[1],
): RoamingHistoryEvent[] {
  return projectAssociationHistory(records, scope).history;
}

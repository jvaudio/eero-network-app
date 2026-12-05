import type { Engine } from "../engine";
import { CONFIG_SNAPSHOT_FEED } from "../monitoring/store";
import type { MonitoringObservation, MonitoringPartition, MonitoringSource } from "../monitoring/types";
import { recoveryObservationSchema, type RecoveryObservation } from "../recovery";
import { compareRecoveryObservations, type TimedRecoveryObservation } from "./recoveryDrift";
import type { WanTimelineEvent } from "./timeline";

export const WAN_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_SNAPSHOT_BYTES = 256 * 1024;

type SourceKind = Extract<MonitoringSource["kind"], "demo" | "fake" | "eero-cloud">;

/** Called by the existing site collector. Its generation and revision checks own the write. */
export function createWanConfigCollector(engine: Engine, kind: SourceKind, now = Date.now) {
  const source = { kind, viewpoint: "recovery-snapshot" };
  return async (networkId: string, at: number): Promise<MonitoringObservation | null> => {
    const { observations } = await engine.monitoring.read(networkId);
    const previous = observations.findLast((row) =>
      row.source.kind === kind && row.source.viewpoint === source.viewpoint &&
      (row.kind === CONFIG_SNAPSHOT_FEED || (row.kind === "gap" && row.data.feed === CONFIG_SNAPSHOT_FEED)),
    );
    if (previous && at - previous.observedAt < WAN_SNAPSHOT_INTERVAL_MS) return null;

    const result = await engine.execute<RecoveryObservation>("recovery.snapshot.observe", { networkId });
    const parsed = result.ok ? recoveryObservationSchema.safeParse(result.result) : null;
    const completedAt = Math.max(at, now());
    if (!parsed?.success || Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > MAX_SNAPSHOT_BYTES) {
      return {
        id: `${CONFIG_SNAPSHOT_FEED}:gap:${at}`,
        kind: "gap",
        observedAt: at,
        collectedAt: completedAt,
        source,
        freshness: { state: "unavailable", reason: "Configuration snapshot unavailable" },
        data: { networkId, feed: CONFIG_SNAPSHOT_FEED, from: at, to: at + WAN_SNAPSHOT_INTERVAL_MS, reason: "source-unavailable" },
      };
    }
    return {
      id: `${CONFIG_SNAPSHOT_FEED}:${completedAt}`,
      kind: CONFIG_SNAPSHOT_FEED,
      observedAt: completedAt,
      collectedAt: completedAt,
      source,
      freshness: { state: "historical" },
      data: { networkId, observation: parsed.data },
    };
  };
}

export function retainedConfigSnapshots(
  partition: MonitoringPartition, networkId: string, kind: SourceKind, asOf: number,
): TimedRecoveryObservation[] {
  const slots = new Map<number, TimedRecoveryObservation | null>();
  for (const row of partition.observations) {
    if (row.kind !== CONFIG_SNAPSHOT_FEED || row.data.networkId !== networkId || row.source.kind !== kind ||
        row.source.viewpoint !== "recovery-snapshot" || row.freshness.state === "unavailable" || row.collectedAt > asOf ||
        !Number.isSafeInteger(row.observedAt) || row.observedAt < 0 || row.observedAt > row.collectedAt) continue;
    const parsed = recoveryObservationSchema.safeParse(row.data.observation);
    if (!parsed.success) continue;
    // Conflicting captures for one timestamp cannot establish an observation.
    slots.set(row.observedAt, slots.has(row.observedAt) ? null : {
      ...parsed.data,
      networkId,
      observedAt: row.observedAt,
      source: kind === "eero-cloud" ? "provider" : "synthetic",
    });
  }
  return [...slots.values()].filter((row) => row !== null).sort((a, b) => a.observedAt - b.observedAt);
}

export function configHistory(snapshots: readonly TimedRecoveryObservation[]) {
  return snapshots.map((current, index) => {
    const previous = snapshots[index - 1];
    const compared = previous ? compareRecoveryObservations(previous, current) : undefined;
    return {
      observedAt: current.observedAt,
      source: current.source,
      previousObservedAt: previous?.observedAt ?? null,
      changes: compared?.status === "compared" ? compared.changes : [],
      unavailableSettings: compared?.status === "compared" ? compared.unavailableSettingIds.length : 0,
      coveredKinds: current.coveredKinds,
      hasSnapshot: current.snapshot.items.length > 0,
    };
  }).reverse();
}

export function configTimelineEvents(networkId: string, history: ReturnType<typeof configHistory>): WanTimelineEvent[] {
  return history.flatMap(({ observedAt, previousObservedAt, changes }) =>
    changes.length && previousObservedAt !== null ? [{
      networkId, observedAt, previousObservedAt, source: "configuration", kind: "configuration", deviceIds: [],
      summary: changes.length === 1 ? "One setting changed between snapshots" : `${changes.length} settings changed between snapshots`,
    }] : [],
  );
}

import { SPEEDTEST_GIVE_UP_MS } from "../commands/internet";
import type { Engine } from "../engine";
import type { SpeedHistory, SpeedTest, SpeedTestRun } from "../model";
import type { MonitoringData, MonitoringPartition, MonitoringSource, MonitoringStore } from "./types";

const HOUR_MS = 60 * 60_000;
// Match the provider clock tolerance used by speedtest.history.
const CLOCK_SKEW_MS = 10_000;

const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function speedSettings(preferences: MonitoringData): { intervalHours: number | null; nextAt: number | null } {
  const interval = preferences.speedIntervalHours;
  const nextAt = preferences.speedNextAt;
  const intervalHours = typeof interval === "number" && Number.isInteger(interval) && interval >= 1 && interval <= 168 ? interval : null;
  return { intervalHours, nextAt: intervalHours !== null && timestamp(nextAt) ? nextAt : null };
}

type Slot = {
  slot: number;
  intervalHours: number;
  revision: number;
  enablementRevision: number;
  historyRevision: number;
  nextAt: number;
};
type Accepted = { startedAt: number; resultAt: number; baseline: number | null };
type Pending = Slot & { accepted: Accepted | null };

function readPending(preferences: MonitoringData): Pending | null {
  const raw = preferences.speedPending;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { slot, intervalHours, revision, enablementRevision, historyRevision, nextAt, accepted } = raw;
  if (!timestamp(slot) || !timestamp(intervalHours) || !timestamp(revision) || !timestamp(nextAt) ||
      !timestamp(enablementRevision) || !timestamp(historyRevision)) return null;
  const claim = { slot, intervalHours, revision, enablementRevision, historyRevision, nextAt };
  if (accepted === null) return { ...claim, accepted };
  if (!accepted || typeof accepted !== "object" || Array.isArray(accepted)) return null;
  const { startedAt, resultAt, baseline } = accepted;
  if (!timestamp(startedAt) || !timestamp(resultAt) || (baseline !== null && !timestamp(baseline))) return null;
  return { ...claim, accepted: { startedAt, resultAt, baseline } };
}

const revisionOf = (value: unknown): number => timestamp(value) ? value : 0;

function stillScheduled(preferences: MonitoringData, slot: Slot): boolean {
  const { intervalHours, nextAt } = speedSettings(preferences);
  return preferences.enabled === true && intervalHours === slot.intervalHours && nextAt === slot.nextAt &&
    revisionOf(preferences.speedRevision) === slot.revision && revisionOf(preferences.enablementRevision) === slot.enablementRevision &&
    revisionOf(preferences.historyRevision) === slot.historyRevision;
}

function ownsSlot(preferences: MonitoringData, slot: Slot): boolean {
  const pending = readPending(preferences);
  return pending?.slot === slot.slot && pending.revision === slot.revision && pending.nextAt === slot.nextAt;
}

function validMeasurement(row: SpeedTest): boolean {
  const valid = (mbps: number | null): boolean => mbps !== null && Number.isFinite(mbps) && mbps >= 0;
  return (valid(row.downMbps) || valid(row.upMbps)) &&
    (row.downMbps === null || valid(row.downMbps)) && (row.upMbps === null || valid(row.upMbps));
}

/** Ticks are serialized per store and network for the single monitoring host. */
const activeByStore = new WeakMap<MonitoringStore, Set<string>>();

export function createSpeedScheduler({
  engine,
  store,
  now = Date.now,
  canSend = () => true,
  mayStart,
  source = { kind: engine.backend.kind === "demo" ? "demo" : "eero-cloud" },
}: {
  engine: Engine;
  store: MonitoringStore;
  now?: () => number;
  canSend?: () => boolean;
  mayStart?: (networkId: string) => Promise<boolean>;
  source?: MonitoringSource;
}): { run(networkId: string): Promise<void> } {
  const active = activeByStore.get(store) ?? new Set<string>();
  activeByStore.set(store, active);

  type Outcome = "skipped" | "failed" | "uncertain" | "timed-out" | "cancelled";

  function finish(partition: MonitoringPartition, slot: Slot, outcome: Outcome, reason: string): void {
    delete partition.preferences.speedPending;
    if (revisionOf(partition.preferences.historyRevision) !== slot.historyRevision) return;
    const at = now();
    partition.observations.push({
      id: `speed-run:${slot.slot}`,
      kind: "speed-run",
      observedAt: at,
      collectedAt: at,
      source,
      freshness: { state: "historical" },
      data: { scheduled: true, slot: slot.slot, outcome, reason },
    });
  }

  async function fail(networkId: string, slot: Slot, outcome: Outcome, reason: string): Promise<void> {
    await store.update(networkId, (partition) => {
      if (!ownsSlot(partition.preferences, slot)) return;
      finish(partition, slot, outcome, reason);
    });
  }

  const history = (networkId: string) => engine.execute<SpeedHistory>("speedtest.history", { networkId, range: "week" }, { fresh: true });

  async function poll(networkId: string, pending: Slot, accepted: Accepted): Promise<void> {
    const deadline = accepted.startedAt + SPEEDTEST_GIVE_UP_MS;
    const response = await history(networkId);
    if (!response.ok && now() < deadline) return;

    await store.update(networkId, (partition) => {
      const { preferences } = partition;
      if (!ownsSlot(preferences, pending)) return;
      if (!stillScheduled(preferences, pending)) {
        finish(partition, pending, "cancelled", "schedule-changed");
        return;
      }
      if (!response.ok) {
        finish(partition, pending, "uncertain", response.error.code);
        return;
      }

      const candidates = response.result.tests.filter((row) => {
        const at = Date.parse(row.at);
        return at > (accepted.baseline ?? -1) && at >= accepted.startedAt - CLOCK_SKEW_MS && at < deadline && validMeasurement(row);
      });
      const [row] = candidates;
      if (row && candidates.length === 1 && response.result.running === null) {
        delete preferences.speedPending;
        partition.observations.push({
          id: `speed:${pending.slot}`,
          kind: "speed",
          observedAt: Date.parse(row.at),
          collectedAt: now(),
          source,
          freshness: { state: "historical" },
          data: { downMbps: row.downMbps, upMbps: row.upMbps, rating: row.rating, scheduled: true },
        });
      } else if (candidates.length > 1) {
        finish(partition, pending, "uncertain", "ambiguous-history");
      } else if (now() >= deadline) {
        finish(partition, pending, "timed-out", "no-correlated-result");
      }
    });
  }

  async function start(networkId: string, slot: Slot): Promise<void> {
    if (mayStart && !await mayStart(networkId)) {
      await fail(networkId, slot, "skipped", "permission-unavailable");
      return;
    }
    const before = await history(networkId);
    const current = await store.read(networkId);
    if (!ownsSlot(current.preferences, slot)) return;
    if (!canSend() || !stillScheduled(current.preferences, slot)) {
      await fail(networkId, slot, "cancelled", "schedule-changed");
      return;
    }
    if (!before.ok) {
      await fail(networkId, slot, "skipped", before.error.code);
      return;
    }
    if (before.result.running) {
      await fail(networkId, slot, "skipped", "test-already-running");
      return;
    }

    const baseline = before.result.tests.reduce<number | null>((latest, row) => {
      const at = Date.parse(row.at);
      return timestamp(at) ? Math.max(latest ?? 0, at) : latest;
    }, null);
    const response = await engine.execute<SpeedTestRun>("speedtest.run", { networkId });
    if (!response.ok) {
      const { code } = response.error;
      const outcome = code === "rate_limited" ? "skipped" : code === "network_error" || code === "eero_error" ? "uncertain" : "failed";
      await fail(networkId, slot, outcome, code);
      return;
    }

    const startedAt = Date.parse(response.result.startedAt);
    const resultAt = Date.parse(response.result.resultAt);
    if (response.result.networkId !== networkId || !timestamp(startedAt) || !timestamp(resultAt) ||
        resultAt < startedAt || resultAt >= startedAt + SPEEDTEST_GIVE_UP_MS) {
      await fail(networkId, slot, "uncertain", "invalid-start-response");
      return;
    }

    await store.update(networkId, (partition) => {
      const { preferences } = partition;
      if (!ownsSlot(preferences, slot)) return;
      if (!stillScheduled(preferences, slot)) {
        finish(partition, slot, "cancelled", "schedule-changed");
        return;
      }
      preferences.speedPending = { ...slot, accepted: { startedAt, resultAt, baseline } };
    });
  }

  async function tick(networkId: string): Promise<void> {
    const { preferences } = await store.read(networkId);
    const pending = readPending(preferences);
    if (pending) {
      if (!stillScheduled(preferences, pending)) {
        await fail(networkId, pending, "cancelled", "schedule-changed");
      } else if (!pending.accepted) {
        // A previous process may have sent the write before losing its response.
        await fail(networkId, pending, "uncertain", "interrupted-start");
      } else if (now() >= pending.accepted.resultAt) {
        await poll(networkId, pending, pending.accepted);
      }
      return;
    }

    const { intervalHours, nextAt } = speedSettings(preferences);
    const at = now();
    if (preferences.enabled !== true || intervalHours === null || nextAt === null || at < nextAt) return;
    const interval = intervalHours * HOUR_MS;
    const slot = nextAt + Math.floor((at - nextAt) / interval) * interval;
    const claim: Slot = {
      slot, intervalHours, nextAt: slot + interval,
      revision: revisionOf(preferences.speedRevision),
      enablementRevision: revisionOf(preferences.enablementRevision),
      historyRevision: revisionOf(preferences.historyRevision),
    };
    let claimed = false;
    await store.update(networkId, ({ preferences }) => {
      if (!stillScheduled(preferences, { ...claim, nextAt }) || preferences.speedPending !== undefined) return;
      preferences.speedPending = { ...claim, accepted: null };
      preferences.speedNextAt = claim.nextAt;
      claimed = true;
    });
    if (claimed) await start(networkId, claim);
  }

  return {
    async run(networkId) {
      if (active.has(networkId)) return;
      active.add(networkId);
      try {
        await tick(networkId);
      } finally {
        active.delete(networkId);
      }
    },
  };
}

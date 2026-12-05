import { randomUUID } from "node:crypto";
import { type MonitoringClock, type MonitoringGapReason, type MonitoringObservation, type MonitoringPartition, type MonitoringStore, systemMonitoringClock } from "./types";

type CollectorOptions = {
  store: MonitoringStore;
  clock?: MonitoringClock;
  intervalMs?: number;
  listNetworks: () => Promise<string[]>;
  collect: (networkId: string, collectedAt: number, signal: AbortSignal) => Promise<MonitoringObservation[]>;
  afterCollect?: (networkId: string) => Promise<void>;
  onError?: (error: unknown) => void;
  /** Prevent parallel app instances sharing the same storage from duplicating collection. */
  lease?: boolean;
};

type Coverage = {
  session: string;
  through: number;
  enablementRevision: number;
  pending: MonitoringGapReason | null;
};

function readCoverage(partition: MonitoringPartition): Coverage | undefined {
  const coverage = partition.preferences.collectorCoverage;
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)) return;
  const { session, through, enablementRevision, pending } = coverage;
  if (typeof session !== "string" || typeof through !== "number" || !Number.isFinite(through) || typeof enablementRevision !== "number") return;
  return {
    session,
    through,
    enablementRevision,
    pending: pending === "sleep" || pending === "shutdown" || pending === "source-unavailable" || pending === "disabled" ? pending : null,
  };
}

function readRevisions({ preferences }: MonitoringPartition) {
  return {
    history: typeof preferences.historyRevision === "number" ? preferences.historyRevision : 0,
    enablement: typeof preferences.enablementRevision === "number" ? preferences.enablementRevision : 0,
    wanProbe: typeof preferences.wanProbeRevision === "number" ? preferences.wanProbeRevision : 0,
  };
}

function revisionsMatch(partition: MonitoringPartition, expected: ReturnType<typeof readRevisions>) {
  const revisions = readRevisions(partition);
  return revisions.history === expected.history && revisions.enablement === expected.enablement && revisions.wanProbe === expected.wanProbe;
}

function addGap(partition: MonitoringPartition, from: number, to: number, reason: MonitoringGapReason, collectedAt: number) {
  if (to <= from) return;
  const id = `collector-gap:${reason}:${from}:${to}`;
  if (partition.observations.some(observation => observation.id === id)) return;
  partition.observations.push({
    id,
    kind: "gap",
    observedAt: to,
    collectedAt,
    source: { kind: "local" },
    freshness: { state: "historical" },
    data: { from, to, reason },
  });
}

export function createMonitoringCollector({
  store,
  clock = systemMonitoringClock,
  intervalMs = 60_000,
  listNetworks,
  collect,
  afterCollect,
  onError,
  lease = false,
}: CollectorOptions) {
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError("Monitoring interval must be an integer in the timer range");
  }

  const session = randomUUID();
  let state: "idle" | "running" | "suspended" | "stopped" = "idle";
  let generation = 0;
  let inFlight: Promise<void> | undefined;
  let inFlightAbort: AbortController | undefined;
  let timer: ReturnType<MonitoringClock["setTimeout"]> | undefined;
  let transition = Promise.resolve();
  let runOnActivation = false;
  const known = new Map<string, { revisions: ReturnType<typeof readRevisions>; at: number }>();
  const membershipGaps = new Set<string>();

  function report(error: unknown) {
    try {
      onError?.(error);
    } catch {
      // An error reporter must never interrupt collection or scheduling.
    }
  }

  function clearTimer() {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    if (state !== "running" || timer !== undefined || inFlight) return;
    const delay = runOnActivation ? 0 : intervalMs;
    timer = clock.setTimeout(() => {
      timer = undefined;
      void runOnce();
    }, delay);
  }

  function recordAttempt(partition: MonitoringPartition, at: number, observations: MonitoringObservation[] | undefined, membershipFailed: boolean) {
    const previous = readCoverage(partition);
    const enablementRevision = readRevisions(partition).enablement;
    const collectedAt = clock.now();
    if (previous && at < previous.through) return false;

    if (previous) {
      let gap = previous.pending;
      if (previous.enablementRevision !== enablementRevision) gap = "disabled";
      else if (!gap && previous.session !== session) gap = "restart";
      else if (!gap && (!observations || membershipFailed)) gap = "source-unavailable";
      else if (!gap && at - previous.through >= intervalMs * 2) gap = "collector-delay";
      if (gap) addGap(partition, previous.through, at, gap, collectedAt);
    }

    if (observations) {
      const ids = new Set(partition.observations.map(observation => observation.id));
      for (const observation of observations) {
        if (!ids.has(observation.id)) {
          partition.observations.push(observation);
          ids.add(observation.id);
        }
      }
    }
    partition.preferences.collectorCoverage = {
      session,
      through: at,
      enablementRevision,
      pending: observations ? null : "source-unavailable",
    };
    return true;
  }

  async function tick(current: number, signal: AbortSignal) {
    await transition;
    if (current !== generation) return;
    let networks: string[];
    try {
      if (lease && store.tryCollectorLease && !await store.tryCollectorLease(session, intervalMs * 4)) return;
      if (current !== generation) return;
      networks = await listNetworks();
    } catch (error) {
      report(error);
      // Defer writing gaps until membership is confirmed again.
      if (current === generation) for (const networkId of known.keys()) membershipGaps.add(networkId);
      return;
    }
    if (current !== generation) return;

    const authorized = new Set(networks);
    for (const networkId of known.keys()) {
      if (!authorized.has(networkId)) {
        known.delete(networkId);
        membershipGaps.delete(networkId);
      }
    }
    for (const networkId of authorized) {
      if (current !== generation) return;
      try {
        const partition = await store.read(networkId);
        if (current !== generation) return;
        const revisions = readRevisions(partition);
        if (partition.preferences.enabled !== true) {
          known.delete(networkId);
          membershipGaps.delete(networkId);
          continue;
        }
        const at = clock.now();
        known.set(networkId, { revisions, at });
        let observations: MonitoringObservation[] | undefined;
        try {
          observations = await collect(networkId, at, signal);
        } catch (error) {
          report(error);
        }
        if (current !== generation) return;
        if (lease && store.tryCollectorLease && !await store.tryCollectorLease(session, intervalMs * 4)) return;
        if (current !== generation) return;
        let recorded = false;
        await store.update(networkId, candidate => {
          if (current === generation && candidate.preferences.enabled === true && revisionsMatch(candidate, revisions)) {
            recorded = recordAttempt(candidate, at, observations, membershipGaps.has(networkId));
          }
        });
        membershipGaps.delete(networkId);
        if (recorded && observations && afterCollect && current === generation) {
          const saved = await store.read(networkId);
          if (current === generation && saved.preferences.enabled === true && revisionsMatch(saved, revisions)) {
            await afterCollect(networkId);
          }
        }
      } catch (error) {
        report(error);
      }
    }
  }

  function runOnce(): Promise<void> {
    if (state === "suspended" || state === "stopped") return Promise.resolve();
    if (inFlight) return inFlight;
    clearTimer();
    runOnActivation = false;
    const controller = new AbortController();
    inFlightAbort = controller;
    inFlight = tick(generation, controller.signal).finally(() => {
      inFlightAbort = undefined;
      inFlight = undefined;
      schedule();
    });
    return inFlight;
  }

  function activate() {
    if (state === "running") return;
    state = "running";
    generation++;
    runOnActivation = true;
    if (!inFlight) void runOnce();
  }

  function interrupt(next: "suspended" | "stopped", reason: "sleep" | "shutdown" | "source-unavailable"): Promise<void> {
    if (state === next || state === "stopped") return transition;
    state = next;
    generation++;
    inFlightAbort?.abort();
    clearTimer();
    const observedNetworks = [...known];
    const at = clock.now();
    if (next === "stopped") {
      known.clear();
      membershipGaps.clear();
    }
    transition = transition.then(async () => {
      for (const [networkId, prior] of observedNetworks) {
        try {
          await store.update(networkId, partition => {
            if (partition.preferences.enabled !== true || !revisionsMatch(partition, prior.revisions)) return;
            const coverage = readCoverage(partition) ?? {
              session, through: prior.at, enablementRevision: prior.revisions.enablement, pending: null,
            };
            if (lease && coverage.session !== session) return;
            const previousReason = coverage.pending ?? (coverage.session === session ? reason : "restart");
            addGap(partition, coverage.through, at, previousReason, at);
            partition.preferences.collectorCoverage = { ...coverage, through: Math.max(at, coverage.through), pending: reason };
          });
        } catch (error) {
          report(error);
        }
      }
      if (next === "stopped" && lease) {
        try {
          await store.releaseCollectorLease?.(session);
        } catch (error) {
          report(error);
        }
      }
    });
    return transition;
  }

  return {
    start: activate,
    suspend: (reason: "sleep" | "source-unavailable" = "sleep") => interrupt("suspended", reason),
    resume: () => {
      if (state === "suspended") activate();
    },
    stop: () => interrupt("stopped", "shutdown"),
    runOnce,
  };
}

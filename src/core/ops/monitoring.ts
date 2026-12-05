import { MONITORING_INTERVAL_MS } from "../monitoring/source";
import type { MonitoringStore } from "../monitoring/types";
import { DESKTOP_WAN_BOUND_AT, desktopWanBinding, usesDesktopWanCadence } from "../wan/desktopBinding";
import { readWanMonitoringHistory, WAN_PROBE_VIEWPOINT_PREFERENCE, WAN_QUALITY_FEED } from "../wan/monitoring";
import { WAN_PROBE_LIMITS } from "../wan/quality";
import { buildWanTimeline } from "../wan/timeline";
import { projectWanAlertMeasurements } from "./samples";
import type { SiteHealthDetail } from "./sites";

const HISTORY_MS = 24 * 60 * 60 * 1_000;

export async function siteWanEvidence(
  store: MonitoringStore,
  kind: "demo" | "fake" | "host",
  networkId: string,
  now: number,
) {
  const partition = await store.read(networkId);
  const { preferences } = partition;
  const viewpoint = preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
  const binding = kind === "host" ? desktopWanBinding(preferences) : null;
  const start = preferences[DESKTOP_WAN_BOUND_AT];
  const observationStartedAt = kind !== "host" ? undefined :
    typeof start === "number" && Number.isSafeInteger(start) && start >= 0 && start <= now ? start :
    partition.observations.findLast((row) => row.kind === "gap" && row.source.kind === "host" &&
      row.source.viewpoint === viewpoint && row.data.networkId === networkId && row.data.feed === WAN_QUALITY_FEED &&
      row.data.bindingStart === true && row.observedAt <= now && row.collectedAt <= now)?.observedAt;
  // Check again inside the synchronous alert transaction and at delivery policy lookup.
  function collectionIsCurrent() {
    if (preferences.enabled !== true || (kind === "host" && !binding)) return false;
    try {
      const current = store.readPreferencesNow?.(networkId);
      return !!current && current.enabled === true && current.enablementRevision === preferences.enablementRevision &&
        current.historyRevision === preferences.historyRevision && current.wanProbeRevision === preferences.wanProbeRevision &&
        current[WAN_PROBE_VIEWPOINT_PREFERENCE] === viewpoint && (kind !== "host" ||
          desktopWanBinding(current)?.lanFingerprint === binding?.lanFingerprint);
    } catch {
      return false;
    }
  }
  const history = readWanMonitoringHistory(partition, {
    networkId,
    from: Math.max(0, now - HISTORY_MS),
    to: now + 1,
    maxSampleGapMs: kind === "host" && !usesDesktopWanCadence(partition.preferences)
      ? WAN_PROBE_LIMITS.cadenceMs : MONITORING_INTERVAL_MS * 1.5,
    correlationWindowMs: 120_000,
  }, kind);
  const timeline = buildWanTimeline(history);
  const observed = new Set(timeline.samples.map(({ observedAt }) => observedAt));
  const incidents: SiteHealthDetail[] | null = timeline.samples.length ? timeline.incidents.slice(-10).reverse().map(incident => ({
    id: JSON.stringify([incident.state, incident.firstObservedAt]),
    label: incident.state.replaceAll("-", " "),
    deviceId: incident.deviceIds[0],
    at: incident.firstObservedAt,
  })) : null;
  return {
    incidents,
    observationStartedAt,
    collectionIsCurrent,
    measurements: projectWanAlertMeasurements(networkId, {
      ...timeline,
      samplingGaps: timeline.gaps.map(({ from, to, reason }) => ({
        networkId, origin: timeline.origin, to,
        // Keep the final measured sample when a missing interval starts at it.
        from: reason === "missing-samples" && observed.has(from) ? from + 1 : from,
      })),
    }),
  };
}

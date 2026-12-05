import { MONITORING_INTERVAL_MS } from "../monitoring/source";
import type { MonitoringStore } from "../monitoring/types";
import { readWanMonitoringHistory } from "../wan/monitoring";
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
  const history = readWanMonitoringHistory(partition, {
    networkId,
    from: Math.max(0, now - HISTORY_MS),
    to: now + 1,
    maxSampleGapMs: kind === "host" ? WAN_PROBE_LIMITS.cadenceMs : MONITORING_INTERVAL_MS * 1.5,
    correlationWindowMs: 120_000,
  }, kind);
  const timeline = buildWanTimeline(history);
  const incidents: SiteHealthDetail[] | null = timeline.samples.length ? timeline.incidents.slice(-10).reverse().map(incident => ({
    id: JSON.stringify([incident.state, incident.firstObservedAt]),
    label: incident.state.replaceAll("-", " "),
    deviceId: incident.deviceIds[0],
    at: incident.firstObservedAt,
  })) : null;
  return {
    incidents,
    measurements: projectWanAlertMeasurements(networkId, history),
  };
}

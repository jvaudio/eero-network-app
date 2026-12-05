import { WAN_QUALITY_FEED } from "../wan/monitoring";
import type { MonitoringObservation } from "./types";

/** Persist a scoped cutoff. The reader ends it at the next verified sample. */
export function desktopProbeGap(networkId: string, viewpoint: string, at: number, reason: string, boundary?: "start" | "end"): MonitoringObservation {
  return {
    id: `${WAN_QUALITY_FEED}:transition:${viewpoint}:${at}:${reason}`,
    kind: "gap",
    source: { kind: "host", viewpoint },
    observedAt: at,
    collectedAt: at,
    freshness: { state: "unavailable", reason },
    data: {
      networkId, feed: WAN_QUALITY_FEED, from: at, to: at + 1, reason: "source-unavailable",
      ...(boundary === "start" ? { bindingStart: true } : {}),
      ...(boundary === "end" ? { bindingEnded: true } : {}),
    },
  };
}

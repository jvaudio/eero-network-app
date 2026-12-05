import { MONITORING_INTERVAL_MS } from "../core/monitoring/source";
import type { MonitoringData, MonitoringObservation } from "../core/monitoring/types";
import { desktopWanBinding, matchesDesktopWan } from "../core/wan/desktopBinding";
import { encodeWanMonitoringObservation, WAN_QUALITY_FEED } from "../core/wan/monitoring";
import { createWanProbeSampler } from "../core/wan/quality";
import { DESKTOP_WAN_TARGETS, type DesktopWanTransport } from "./wanTransport";

export function createHostWanCollector(transport: DesktopWanTransport, now = Date.now, elapsed = () => performance.now()) {
  const pending = new Map<string, AbortController>();
  let lastStart = -Infinity;

  return {
    cancel(networkId: string) {
      pending.get(networkId)?.abort();
    },
    async collect(networkId: string, at: number, readPreferences: () => Promise<MonitoringData>, lifecycle: AbortSignal): Promise<MonitoringObservation | null> {
      if (lifecycle.aborted || pending.has(networkId)) return null;
      const controller = new AbortController();
      const signal = AbortSignal.any([lifecycle, controller.signal]);
      pending.set(networkId, controller);
      let watch: ReturnType<typeof setInterval> | undefined;
      try {
        const preferences = await readPreferences();
        const binding = desktopWanBinding(preferences);
        if (!binding || preferences.enabled !== true || signal.aborted) return null;
        const source = { kind: "host", viewpoint: binding.viewpoint } as const;
        const gap = (lostBinding: boolean): MonitoringObservation => ({
          id: `${WAN_QUALITY_FEED}:gap:${binding.viewpoint}:${at}`,
          kind: "gap",
          source,
          observedAt: at,
          collectedAt: Math.max(at, now()),
          freshness: { state: "unavailable", reason: lostBinding ? "Desktop LAN binding unavailable" : "Desktop probe slot unavailable" },
          data: { networkId, feed: WAN_QUALITY_FEED, from: at, to: at + 1, reason: "source-unavailable", lostBinding },
        });
        const readLan = () => transport.readLan(AbortSignal.any([signal, AbortSignal.timeout(3_000)])).catch(() => null);
        const stillEnabled = async () => {
          if (signal.aborted) return false;
          const current = await readPreferences().catch(() => null);
          if (current?.enabled !== true || current.enablementRevision !== preferences.enablementRevision ||
              current.wanProbeRevision !== preferences.wanProbeRevision || desktopWanBinding(current)?.viewpoint !== binding.viewpoint) {
            controller.abort();
          }
          return !signal.aborted;
        };

        const lan = await readLan();
        if (!await stillEnabled()) return null;
        if (!lan || !matchesDesktopWan(networkId, binding, lan)) return gap(true);
        if (elapsed() - lastStart < MONITORING_INTERVAL_MS) return null;
        lastStart = elapsed();
        // Another process can change monitoring settings without a desktop callback.
        watch = setInterval(() => void stillEnabled(), 250);
        const sample = await createWanProbeSampler(
          { networkId, origin: "desktop-local", targets: DESKTOP_WAN_TARGETS },
          async (endpoint, attemptSignal) => await stillEnabled() && !attemptSignal.aborted
            ? transport.attempt(lan, endpoint, attemptSignal) : { outcome: "unavailable" },
        )(at, signal);
        if (signal.aborted) return null;
        const current = await readLan();
        if (!await stillEnabled()) return null;
        if (!current || !matchesDesktopWan(networkId, binding, current)) return gap(true);
        if (!sample || sample.targets.every((target) => target.attempted === 0 && !target.limitation)) return gap(false);
        return encodeWanMonitoringObservation(sample, source, Math.max(at, now()));
      } finally {
        if (watch !== undefined) clearInterval(watch);
        pending.delete(networkId);
      }
    },
  };
}

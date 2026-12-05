import { presenceHistory } from "./events";
import { billingPreferences, dataAllowance, inQuietHours, monitoringTimezone } from "./report";
import type { MonitoringStore } from "./types";

export async function claimMonitoringAlert(store: MonitoringStore, networkId: string, now: number, maxAgeMs: number) {
  let result: { title: string; body: string } | undefined;
  await store.update(networkId, ({ observations, preferences }) => {
    if (preferences.enabled !== true) return;
    const prefs = billingPreferences(preferences);
    const silent = inQuietHours(now, monitoringTimezone(observations), prefs);
    const messages: string[] = [];
    const previous = typeof preferences.monitoringAlertThrough === "number" ? preferences.monitoringAlertThrough : now - maxAgeMs;
    const cutoff = Math.max(previous, now - maxAgeMs);
    const watched = Array.isArray(preferences.watchedDevices) ? preferences.watchedDevices : [];
    const recent = observations.filter((row) => row.observedAt >= now - maxAgeMs * 3);
    const count = watched.reduce<number>((total, id) => typeof id === "string"
      ? total + presenceHistory(recent, id, now).alerts.filter((alert) => alert.at > cutoff).length
      : total, 0);
    if (count > 0) messages.push(count === 1 ? "A watched device changed connection state." : `${count} watched-device changes.`);

    const slow = recent.some((row) => row.kind === "speed" && row.observedAt > cutoff && row.observedAt <= now &&
      (row.data.rating === "below_plan" || row.data.rating === "poor"));
    if (slow) messages.push("A scheduled gateway speed test was below your plan.");

    if (prefs.allowanceBytes !== null) {
      const usage = observations.findLast((row) => row.kind === "usage" && row.observedAt <= now);
      const checkedAt = preferences.monitoringUsageCheckedAt;
      if (usage && checkedAt !== usage.collectedAt) {
        preferences.monitoringUsageCheckedAt = usage.collectedAt;
        const allowance = dataAllowance(observations, now, prefs);
        const key = JSON.stringify([allowance.from, prefs.allowanceBytes, prefs.thresholdPercent]);
        if (allowance.thresholdReached && preferences.monitoringAllowanceNotice !== key) {
          preferences.monitoringAllowanceNotice = key;
          messages.push(`Measured usage reached ${prefs.thresholdPercent}% of your allowance.`);
        }
      }
    }

    preferences.monitoringAlertThrough = Math.max(previous, now);
    if (messages.length > 0 && !silent) result = { title: "Network monitoring", body: messages.join(" ") };
  });
  return result;
}

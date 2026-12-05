import { dayStart, tzOffset } from "../demo/backend";
import type { MonitoringData, MonitoringObservation } from "./types";

const DAY = 86_400_000;

export type BillingPreferences = {
  billingDay: number;
  allowanceBytes: number | null;
  thresholdPercent: number;
  quietStart: number | null;
  quietEnd: number | null;
};

export function billingPreferences(preferences: MonitoringData): BillingPreferences {
  const { billingDay, allowanceBytes, thresholdPercent, quietStart, quietEnd } = preferences;
  const hour = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 24 ? value : null;
  return {
    billingDay: typeof billingDay === "number" && Number.isInteger(billingDay) && billingDay >= 1 && billingDay <= 31 ? billingDay : 1,
    allowanceBytes: typeof allowanceBytes === "number" && Number.isSafeInteger(allowanceBytes) && allowanceBytes > 0 ? allowanceBytes : null,
    thresholdPercent: typeof thresholdPercent === "number" && Number.isInteger(thresholdPercent) && thresholdPercent >= 1 && thresholdPercent <= 100
      ? thresholdPercent : 80,
    quietStart: hour(quietStart),
    quietEnd: hour(quietEnd),
  };
}

/** Day names and boundaries follow the configured network time zone. */
export function monitoringTimezone(observations: MonitoringObservation[]): string {
  for (const observation of [...observations].reverse()) {
    if ((observation.kind !== "usage" && observation.kind !== "network-zone") || typeof observation.data.timezone !== "string") continue;
    try {
      new Intl.DateTimeFormat("en", { timeZone: observation.data.timezone });
      return observation.data.timezone;
    } catch {
      // A damaged or obsolete zone must not prevent history reads.
    }
  }
  return "UTC";
}

function localDate(now: number, tz: string): Date {
  return new Date(now + tzOffset(now, tz));
}

function midnight(year: number, month: number, day: number, tz: string): number {
  // Midday UTC plus a timezone-independent correction yields the requested local date.
  const utcNoon = Date.UTC(year, month, day, 12);
  return dayStart(utcNoon - tzOffset(utcNoon, tz), tz);
}

function monthBoundary(year: number, month: number, billingDay: number, tz: string): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return midnight(year, month, Math.min(lastDay, billingDay), tz);
}

export function billingWindow(now: number, tz: string, billingDay: number): { from: number; to: number } {
  const date = localDate(now, tz);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const current = monthBoundary(year, month, billingDay, tz);
  return current <= now ? { from: current, to: monthBoundary(year, month + 1, billingDay, tz) }
    : { from: monthBoundary(year, month - 1, billingDay, tz), to: current };
}

export function inQuietHours(now: number, tz: string, { quietStart, quietEnd }: BillingPreferences): boolean {
  if (quietStart === null || quietEnd === null || quietStart === quietEnd) return false;
  const hour = localDate(now, tz).getUTCHours();
  return quietStart < quietEnd ? quietStart <= hour && hour < quietEnd : quietStart <= hour || hour < quietEnd;
}

function dayCount(from: number, to: number, tz: string): number {
  const ordinal = (at: number) => Math.floor((at + tzOffset(at, tz)) / DAY);
  return ordinal(to) - ordinal(from);
}

function usagePoints(observations: MonitoringObservation[], now: number, tz: string, from: number) {
  const days = new Map<number, { bytes: number; complete: boolean }>();
  const snapshots = observations.filter((row) => row.kind === "usage" && row.data.timezone === tz && row.observedAt <= now)
    .sort((a, b) => a.observedAt - b.observedAt || a.id.localeCompare(b.id));
  for (const snapshot of snapshots) {
    if (!Array.isArray(snapshot.data.points)) continue;
    const capturedDay = dayStart(snapshot.observedAt, tz);
    for (const value of snapshot.data.points) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const { at, down, up } = value;
      if (typeof at !== "number" || !Number.isFinite(at) || at < from || at > snapshot.observedAt || dayStart(at, tz) !== at) continue;
      if (typeof down !== "number" || typeof up !== "number" || !Number.isSafeInteger(down + up) || down < 0 || up < 0) continue;
      days.set(at, { bytes: down + up, complete: at < capturedDay });
    }
  }
  return days;
}

export function dataAllowance(observations: MonitoringObservation[], now: number, preferences: BillingPreferences) {
  const timezone = monitoringTimezone(observations);
  const { from, to } = billingWindow(now, timezone, preferences.billingDay);
  const today = dayStart(now, timezone);
  const days = usagePoints(observations, now, timezone, from);
  const elapsedDays = dayCount(from, today, timezone);
  const complete = [...days.values()].filter((day) => day.complete);
  const usedBytes = days.size > 0 ? [...days.values()].reduce((sum, day) => sum + day.bytes, 0) : null;
  const projectedBytes = elapsedDays > 0 && complete.length === elapsedDays
    ? Math.round(complete.reduce((sum, day) => sum + day.bytes, 0) * dayCount(from, to, timezone) / elapsedDays)
    : null;
  const latest = observations.filter((row) => (row.kind === "usage" || (row.kind === "gap" && row.data.feed === "usage")) && row.observedAt <= now)
    .sort((a, b) => b.observedAt - a.observedAt)[0];
  const state = usedBytes === null ? "unavailable"
    : complete.length === elapsedDays && days.has(today) && latest?.freshness.state !== "unavailable" ? "measured" : "partial";
  const reason = latest?.freshness.state === "unavailable" ? latest.freshness.reason
    : state === "unavailable" ? "No usage observations in this billing period" : null;
  return {
    state, reason, timezone, from, to, usedBytes, projectedBytes,
    asOf: observations.findLast((row) => row.kind === "usage" && row.observedAt <= now)?.observedAt ?? null,
    observedDays: days.size,
    elapsedDays,
    allowanceBytes: preferences.allowanceBytes,
    thresholdReached: usedBytes !== null && preferences.allowanceBytes !== null &&
      usedBytes >= preferences.allowanceBytes * preferences.thresholdPercent / 100,
  } as const;
}

export type WindowedMonitoringEvent = { id: string; from: number; to: number };
/** Clip intervals at query boundaries; a point belongs to exactly one window. */
export function weeklyEvents<T extends WindowedMonitoringEvent>(events: T[], from: number, to: number): T[] {
  const byId = new Map<string, T>();
  for (const event of events) {
    if (event.to < event.from || event.from >= to || event.to < from || (event.to === from && event.from < from)) continue;
    if (!byId.has(event.id)) byId.set(event.id, { ...event, from: Math.max(event.from, from), to: Math.min(event.to, to) });
  }
  return [...byId.values()].sort((a, b) => b.from - a.from || a.id.localeCompare(b.id));
}

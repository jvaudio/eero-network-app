/**
 * Raw eero data usage to the model: `{series: [{type, sum, values}]}` charts
 * and the per-device, per-profile and per-eero breakdown rows. Shapes are in
 * docs/eero-api/data-model.md (Charts) and docs/architecture/data-model.md
 * (Internet, speed and usage). Totals, busiest bucket and "today so far" are
 * computed in core (src/core/commands/usage.ts), not here.
 */

import type * as M from "../../model";
import { withReportedUsageDirections } from "../../usageEvidence";
import type { RawBreakdownRow, RawProfileUsageRow, RawUsage, RawUsageSeries } from "../raw";
import { compactMac, idFromUrl } from "../urls";

/** A byte count from eero: whole, finite and not negative, else 0. */
export function bytes(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/** Zips the `download` and `upload` series by `time` into points, oldest first. */
export function mapUsagePoints(raw: RawUsage | null | undefined): M.UsagePoint[] {
  const byTime = new Map<number, {
    down: number;
    up: number;
    reports: { down: number; up: number };
    exact: boolean;
  }>();
  for (const s of raw?.series ?? []) {
    const key = s.type === "download" ? "down" : s.type === "upload" ? "up" : null;
    if (!key) continue;
    for (const v of s.values ?? []) {
      const t = typeof v.time === "string" ? Date.parse(v.time) : Number.NaN;
      if (!Number.isFinite(t)) continue;
      const p = byTime.get(t) ?? { down: 0, up: 0, reports: { down: 0, up: 0 }, exact: true };
      const value = v.value;
      p[key] += bytes(value);
      p.reports[key] += 1;
      p.exact &&= typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      byTime.set(t, p);
    }
  }
  return [...byTime.entries()].sort(([a], [b]) => a - b).map(([t, p]) =>
    withReportedUsageDirections({ at: new Date(t).toISOString(), down: p.down, up: p.up },
      p.exact && p.reports.down === 1 && p.reports.up === 1));
}

/** Preserve separate observations so the history reader can detect conflicting overlaps. */
export function mapReportedUsage(raw: RawUsage | null | undefined): M.ReportedUsagePoint[] {
  const points: M.ReportedUsagePoint[] = [];
  for (const series of Array.isArray(raw?.series) ? raw.series : []) {
    const direction = series?.type === "download" ? "down" : series?.type === "upload" ? "up" : null;
    if (!direction || !Array.isArray(series.values)) continue;
    for (const sample of series.values) {
      const value = sample?.value;
      if (typeof sample?.time !== "string" || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
      points.push({ at: sample.time, down: null, up: null, [direction]: value });
    }
  }
  return points;
}

/** Down and up totals of a chart: each series' `sum`, or its values added up when `sum` is missing. */
export function usageTotals(raw: RawUsage | null | undefined): { down: number; up: number } {
  const total = { down: 0, up: 0 };
  for (const s of raw?.series ?? []) {
    const key = s.type === "download" ? "down" : s.type === "upload" ? "up" : null;
    if (key) total[key] += seriesSum(s);
  }
  return total;
}

function seriesSum(s: RawUsageSeries): number {
  if (typeof s.sum === "number") return bytes(s.sum);
  return (s.values ?? []).reduce((n, v) => n + bytes(v.value), 0);
}

/** A breakdown row as eero may send it: flat totals, or a chart of its own. Profile rows carry `profile_id` and `profile_name`. */
export type RawUsageRow = RawBreakdownRow & RawProfileUsageRow & { location?: string; series?: RawUsageSeries[] };

const idText = (v: unknown): string | null => (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.trim()) ? String(v).trim() : null;

const text = (...vs: unknown[]): string | null => {
  for (const v of vs) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
};

const FALLBACK_NAME: Record<M.UsageBreakdown["by"], string> = { device: "Unknown device", profile: "Unnamed profile", eero: "eero" };

/** One breakdown row; `share` is left 0 for core to fill in. */
export function mapBreakdownRow(row: RawUsageRow, by: M.UsageBreakdown["by"]): M.UsageBreakdownRow {
  const urlId = typeof row.url === "string" ? idFromUrl(row.url) : null;
  const id =
    by === "device"
      ? typeof row.mac === "string" && row.mac
        ? compactMac(row.mac)
        : urlId
      : by === "profile"
        ? (idText(row.profile_id) ?? urlId ?? idText(row.id))
        : (urlId ?? idText(row.id));
  const name =
    by === "device"
      ? text(row.nickname, row.display_name, row.name, row.hostname, row.mac)
      : by === "eero"
        ? text(row.location, row.name, row.display_name)
        : text(row.profile_name, row.name, row.display_name);
  const fromSeries = row.series ? usageTotals({ series: row.series }) : null;
  return {
    id: id || null,
    name: name ?? FALLBACK_NAME[by],
    down: row.download !== undefined ? bytes(row.download) : (fromSeries?.down ?? 0),
    up: row.upload !== undefined ? bytes(row.upload) : (fromSeries?.up ?? 0),
    share: 0,
  };
}

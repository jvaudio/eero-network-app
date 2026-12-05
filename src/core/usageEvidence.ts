import type { UsagePoint } from "./model";

// The collector shares usage.get results in the command engine. Keep per-point
// evidence in process so existing usage JSON never needs another field.
const reportedDirections = new WeakSet<UsagePoint>();

export function withReportedUsageDirections(point: UsagePoint, reported: boolean): UsagePoint {
  if (reported) reportedDirections.add(point);
  return point;
}

export function usageDirectionsReported(point: UsagePoint): boolean {
  return reportedDirections.has(point);
}

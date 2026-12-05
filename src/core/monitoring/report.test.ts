import { describe, expect, it } from "vitest";
import { billingPreferences, dataAllowance } from "./report";
import type { MonitoringObservation } from "./types";

const start = Date.parse("2026-11-01T00:00:00Z");
const today = Date.parse("2026-11-02T00:00:00Z");
const now = Date.parse("2026-11-02T12:00:00Z");
const prefs = billingPreferences({ allowanceBytes: 100, thresholdPercent: 50 });

function usage(points: Array<{ at: number; down: number; up: number; reported: boolean }>): MonitoringObservation {
  return {
    id: "fixture-usage",
    kind: "usage",
    observedAt: now,
    collectedAt: now,
    source: { kind: "fake" },
    freshness: { state: "historical" },
    data: { timezone: "UTC", points },
  };
}

describe("billing allowance evidence", () => {
  it("treats a missing direction as unavailable even if the other direction exceeds the threshold", () => {
    const row = usage([{ at: start, down: 60, up: 0, reported: false }]);
    expect(dataAllowance([row], now, prefs)).toMatchObject({
      state: "unavailable", usedBytes: null, projectedBytes: null, observedDays: 0, thresholdReached: false,
    });
  });

  it("keeps a measured zero and withholds a projection over incomplete historical coverage", () => {
    const row = usage([
      { at: start, down: 60, up: 0, reported: false },
      { at: today, down: 0, up: 0, reported: true },
    ]);
    expect(dataAllowance([row], now, prefs)).toMatchObject({
      state: "partial", usedBytes: 0, projectedBytes: null, observedDays: 1, thresholdReached: false,
    });
  });
});

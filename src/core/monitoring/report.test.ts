import { describe, expect, it } from "vitest";
import { billingPreferences, dailyUsage, dataAllowance } from "./report";
import type { MonitoringObservation } from "./types";

const start = Date.parse("2026-11-01T00:00:00Z");
const today = Date.parse("2026-11-02T00:00:00Z");
const now = Date.parse("2026-11-02T12:00:00Z");
const prefs = billingPreferences({ allowanceBytes: 100, thresholdPercent: 50 });

type Point = { at: number; down: number; up: number; reported?: boolean; complete?: boolean; sampledAt?: number };

function usage(points: Point[], observedAt = now): MonitoringObservation {
  return {
    id: `fixture-usage:${observedAt}`,
    kind: "usage",
    observedAt,
    collectedAt: observedAt,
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

  it("lets newer explicit missing evidence invalidate an unmarked legacy zero", () => {
    const legacy = usage([{ at: start, down: 0, up: 0 }], now - 1_000);
    expect(dataAllowance([legacy], now, prefs)).toMatchObject({ usedBytes: 0, projectedBytes: 0 });
    const missing = usage([{ at: start, down: 0, up: 0, reported: false }]);
    expect(dataAllowance([legacy, missing], now, prefs)).toMatchObject({
      state: "unavailable", usedBytes: null, projectedBytes: null, observedDays: 0, thresholdReached: false,
    });
    expect(dailyUsage([legacy, missing], now, 50)).toMatchObject({ usedBytes: null, thresholdReached: null });
  });

  it("keeps a verified completed day's measured zero after a newer incomplete read", () => {
    const sampledAt = now - 1_000;
    const verified = usage([{ at: start, down: 0, up: 0, reported: true, complete: true, sampledAt }], sampledAt);
    const missing = usage([{ at: start, down: 500, up: 0, reported: false }]);
    expect(dataAllowance([verified, missing], now, prefs)).toMatchObject({
      usedBytes: 0, projectedBytes: 0, observedDays: 1, thresholdReached: false,
    });
    expect(dailyUsage([verified, missing], now, 50)).toMatchObject({ state: "complete", usedBytes: 0, thresholdReached: false, asOf: sampledAt });
  });
});

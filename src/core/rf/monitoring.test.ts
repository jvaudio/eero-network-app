import { describe, expect, it } from "vitest";
import type { MonitoringObservation, MonitoringSource, MonitoringValue } from "../monitoring/types";
import { readAssociationHistory } from "./monitoring";

const options = { now: 100_000, source: "eero-cloud", networkId: "site", deviceId: "client" } as const;
const original = { deviceId: "client", inventory: "observed", connected: true, eeroId: "ap-a", band: "5", rssiDbm: -75, rxMbps: 300, txMbps: 240 };
const next = { ...original, eeroId: "ap-b", band: "6", rssiDbm: -52, rxMbps: 650, txMbps: 570 };
function snapshot(at: number, devices: MonitoringValue[] = [original], source: MonitoringSource["kind"] = "eero-cloud", state: "current" | "stale" = "current", suffix = ""): MonitoringObservation {
  return {
    id: `device-association:${at}:${suffix}`, kind: "device-association", observedAt: at, collectedAt: at + 1,
    source: { kind: source, viewpoint: "eero-cloud" }, freshness: { state, expiresAt: at + 60_000 },
    data: { scope: "watched", devices },
  };
}
function gap(at: number, to: number, feed?: string, source: MonitoringSource["kind"] = "local", deviceId?: string): MonitoringObservation {
  return {
    id: `gap:${at}:${feed}`, kind: "gap", observedAt: at, collectedAt: at,
    source: { kind: source }, freshness: { state: "unavailable", reason: "sleep" },
    data: { from: at, to, reason: "sleep", ...(feed ? { feed } : {}), ...(deviceId ? { deviceId } : {}) },
  };
}

describe("MON device association adapter", () => {
  it("consumes the source's original observedAt, scoped AP, band, RSSI and RX/TX", () => {
    expect(readAssociationHistory([
      snapshot(15_000, [next]),
      snapshot(10_000),
      snapshot(12_000, [next], "fake"),
      { ...snapshot(13_000, [next]), source: { kind: "eero-cloud", viewpoint: "different" } },
      gap(11_000, 13_000, "reachability"),
    ], options)).toMatchObject([{
      kind: "roam", certainty: "inferred", startMs: 10_000, endMs: 15_000, provenance: ["provider-snapshot"],
      before: { apId: "ap-a", band: "5", signalDbm: -75, rxMbps: 300, txMbps: 240 },
      after: { apId: "ap-b", band: "6", signalDbm: -52, rxMbps: 650, txMbps: 570 },
    }]);
  });

  it("does not turn absent, out-of-scope or stale snapshots into offline reports or roaming", () => {
    expect(readAssociationHistory([
      snapshot(10_000), snapshot(20_000, [{ deviceId: "client", inventory: "absent" }]),
      snapshot(30_000, [next]), snapshot(35_000, []),
      snapshot(40_000, [next]), snapshot(45_000, [original], "eero-cloud", "stale"), snapshot(50_000, [original]),
      snapshot(110_000, [next]),
    ], options)).toMatchObject([
      { kind: "gap", reason: "missing-status", endMs: 20_000 },
      { kind: "gap", reason: "missing-status", endMs: 35_000 },
      { kind: "gap", reason: "missing-status", endMs: 45_000 },
    ]);
  });

  it("preserves collector and association gaps without letting other feeds or devices mask a roam", () => {
    expect(readAssociationHistory([
      snapshot(10_000), gap(11_000, 20_000, "device-association", "eero-cloud", "different"),
      gap(20_000, 30_000), snapshot(25_000, [original]),
      snapshot(30_000, [next]), gap(31_000, 34_000, "device-association", "eero-cloud"),
      snapshot(34_000, [original]), snapshot(40_000, [next]),
    ], options)).toMatchObject([
      { kind: "gap", startMs: 20_000, endMs: 30_000, provenance: ["collector"] },
      { kind: "gap", startMs: 31_000, endMs: 34_000, provenance: ["provider-snapshot"] },
      { kind: "roam", startMs: 34_000, endMs: 40_000 },
    ]);
  });

  it("requires a matching device observation before offering history", () => {
    expect(readAssociationHistory([snapshot(5_000, []), snapshot(10_000, [original], "fake")], options)).toBeNull();
  });
});

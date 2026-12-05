import { describe, expect, it } from "vitest";
import { inferRoamingHistory, type RoamingObservation, type RoamingRecord } from "./roaming";

const options = { networkId: "network-a", deviceId: "test-client", maxIntervalMs: 100 };
function observation(atMs: number, fields: Partial<RoamingObservation> = {}): RoamingObservation {
  return {
    kind: "observation",
    networkId: options.networkId,
    deviceId: options.deviceId,
    provenance: "synthetic",
    atMs,
    status: "connected",
    apId: "ap-a",
    band: "5",
    signalDbm: -70,
    rxMbps: 400,
    txMbps: 300,
    ...fields,
  };
}

describe("inferRoamingHistory", () => {
  it("bounds AP and band changes with comparable snapshots and preserves metrics and provenance", () => {
    const records = [
      observation(0),
      observation(50, { apId: "ap-b", signalDbm: -54, rxMbps: 600, txMbps: 550 }),
      observation(100, { apId: "ap-b", band: "6" }),
    ];
    expect(inferRoamingHistory(records, options)).toMatchObject([
      {
        kind: "roam", certainty: "inferred", apChanged: true, bandChanged: false,
        startMs: 0, endMs: 50, provenance: ["synthetic"],
        before: { apId: "ap-a", band: "5", signalDbm: -70, rxMbps: 400, txMbps: 300 },
        after: { apId: "ap-b", band: "5", signalDbm: -54, rxMbps: 600, txMbps: 550 },
      },
      { kind: "roam", certainty: "inferred", apChanged: false, bandChanged: true, startMs: 50, endMs: 100 },
    ]);
  });

  it("distinguishes offline and reconnect snapshots and discards stale offline fields", () => {
    const records = [
      observation(0),
      observation(50, { status: "offline" }),
      observation(100, { status: "offline", apId: "stale" }),
      observation(150, { apId: "ap-b" }),
    ];
    const offline = { status: "offline", apId: null, band: null, signalDbm: null, rxMbps: null, txMbps: null };
    expect(inferRoamingHistory(records, options)).toMatchObject([
      { kind: "offline", certainty: "observed", startMs: 0, endMs: 50, after: offline },
      { kind: "reconnect", certainty: "observed", startMs: 100, endMs: 150, before: offline },
    ]);
  });

  it("keeps explicit failures, missing status and cadence gaps distinct", () => {
    const gap = {
      kind: "gap", networkId: options.networkId, fromMs: 50, toMs: 100,
      reason: "collector-error", provenance: "synthetic",
    } as const;
    const records: RoamingRecord[] = [
      observation(0),
      gap,
      { ...gap },
      observation(50, { apId: "ap-b" }),
      observation(75, { status: "offline" }),
      observation(100, { apId: "ap-b" }),
      observation(150, { status: "missing" }),
      observation(200, { status: "offline" }),
      observation(301),
    ];
    expect(inferRoamingHistory(records, options)).toMatchObject([
      { kind: "gap", reason: "collection-failed", collectionReason: "collector-error", certainty: "unknown", startMs: 50, endMs: 100, after: null },
      { kind: "gap", reason: "missing-status", startMs: 100, endMs: 150 },
      { kind: "gap", reason: "cadence", startMs: 200, endMs: 301 },
    ]);
  });

  it("compares known association fields independently and skips wired snapshots", () => {
    const records = [
      observation(0),
      observation(50, { apId: null, band: null, signalDbm: null, rxMbps: null, txMbps: null }),
      observation(100, { apId: "ap-b" }),
      observation(150, { apId: null, band: "6" }),
      observation(200, { band: "wired" }),
      observation(250),
    ];
    expect(inferRoamingHistory(records, options)).toMatchObject([
      { kind: "roam", apChanged: false, bandChanged: true, startMs: 100, endMs: 150 },
    ]);
  });

  it("sorts snapshots, handles duplicates and isolates device and network records", () => {
    const records = [
      observation(100, { apId: "ap-b" }),
      observation(0),
      observation(0),
      observation(25, { deviceId: "another-device", status: "offline" }),
      observation(50, { networkId: "another-network", status: "offline" }),
      observation(150),
      observation(150, { apId: "ap-c" }),
      observation(200),
    ];
    const expected = [
      { kind: "roam", apChanged: true, startMs: 0, endMs: 100 },
      { kind: "gap", reason: "conflicting-snapshots", startMs: 100, endMs: 150 },
    ];
    expect(inferRoamingHistory(records, options)).toMatchObject(expected);
    expect(inferRoamingHistory(records.toReversed(), options)).toEqual(inferRoamingHistory(records, options));
  });

  it("keeps demo and provider evidence from forming a single transition", () => {
    expect(inferRoamingHistory([
      observation(0, { provenance: "demo" }),
      observation(50, { provenance: "provider-snapshot", apId: "ap-b" }),
    ], options)).toMatchObject([
      { kind: "gap", reason: "source-changed", provenance: ["demo", "provider-snapshot"] },
    ]);
  });
});

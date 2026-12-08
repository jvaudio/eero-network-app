import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import { memoryMonitoringStore } from "../monitoring/store";
import example from "../rf/fixtures/phone-survey-v1.json";

const PNG = readFileSync(new URL("../rf/fixtures/survey-floor-plan.png", import.meta.url), "base64");
const NETWORK = "4821907";
const DEV = "024d55100001";
const points = [
  { id: "hall", label: "Hall", x: 0.3, y: 0.48 },
  { id: "study", label: "Study", x: 0.48, y: 0.1 },
];

const engine = () => createEngine({ backend: createDemoBackend() });

describe("survey commands", () => {
  it("checks PNG input and rejects a non-PNG or invalid encoding", async () => {
    const e = engine();
    expect(await e.execute("survey.plan.inspect", { base64: PNG })).toMatchObject({
      ok: true, result: { width: 640, height: 400, mediaType: "image/png" },
    });
    for (const base64 of ["a?", Buffer.from("<svg/>").toString("base64")]) {
      expect(await e.execute("survey.plan.inspect", { base64 })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    }
  });

  it("validates phone captures against the current point set", async () => {
    const e = engine();
    const json = JSON.stringify(example);
    expect(await e.execute("survey.capture.import", { json, points })).toEqual({ ok: true, result: example });
    for (const p of [{ json, points: [points[0]] }, { json: "{", points }]) {
      expect(await e.execute("survey.capture.import", p)).toMatchObject({ ok: false, error: { code: "bad_params" } });
    }
  });

  it("validates runs and returns a paired comparison and export", async () => {
    const e = engine();
    const before = {
      id: "before", networkId: NETWORK, floorPlanDigest: "a".repeat(64), label: "Before", points,
      placements: [{ nodeId: "living", x: 0.1, y: 0.2 }], capture: example,
    };
    const after = {
      ...before, id: "after", label: "After",
      placements: [{ nodeId: "living", x: 0.3, y: 0.4 }],
      capture: { ...example, samples: [{ pointId: "hall", at: "2026-12-04T18:15:00Z", signalDbm: -58 }] },
    };
    expect(await e.execute("survey.run.validate", { run: before })).toEqual({ ok: true, result: before });
    expect(await e.execute("survey.run.validate", { run: { ...before, placements: [] } })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect(await e.execute("survey.compare", { before, after })).toMatchObject({
      ok: true,
      result: {
        comparison: { comparable: true, points: [{ pointId: "hall", measurements: { signalDbm: { delta: 10 } } }] },
        report: { units: { signalDbm: "dBm" }, before: { method: "phone-import", provenance: "synthetic" } },
      },
    });
    expect(await e.execute("survey.compare", { before })).toMatchObject({ ok: false, error: { code: "bad_params" } });
  });

  it("shows demo roaming only for the seeded device on the matching network", async () => {
    const e = engine();
    const result = await e.execute("device.roaming.history", { networkId: NETWORK, device: DEV });
    expect(result).toMatchObject({
      ok: true, result: { status: "available", events: [
        { kind: "roam", certainty: "inferred", before: { apId: "80011" }, after: { apId: "80012" } },
        { kind: "offline" }, { kind: "reconnect" }, { kind: "gap" },
      ] },
    });
    expect(await e.execute("device.roaming.history", { networkId: NETWORK, device: "other-device" })).toEqual({
      ok: true, result: { status: "available", events: [] },
    });
    expect(await e.execute("device.roaming.history", { networkId: NETWORK, device: true })).toMatchObject({
      ok: false, error: { code: "bad_params" },
    });
  });

  it("reads the chosen network's retained samples with separate day and week ranges", async () => {
    const now = Date.UTC(2026, 11, 5, 20);
    const hour = 3_600_000;
    const monitoring = memoryMonitoringStore({ now: () => now });
    await monitoring.update(NETWORK, (partition) => {
      for (const hoursAgo of [8 * 24, 48, 2]) {
        const at = now - hoursAgo * hour;
        partition.observations.push({
          id: `association:${at}`, kind: "device-association", observedAt: at, collectedAt: at,
          source: { kind: "demo", viewpoint: "eero-cloud" }, freshness: { state: "current", expiresAt: at + 60_000 },
          data: { scope: "watched", devices: [{ deviceId: DEV, inventory: "observed", connected: true,
            eeroId: "80012", band: "wired", rssiDbm: null, rxMbps: 1000, txMbps: 1000 }] },
        });
      }
    });
    const e = createEngine({ backend: createDemoBackend(), monitoring, clock: () => now });
    const params = { networkId: NETWORK, device: DEV };
    const samples = async (range?: string) => {
      const response = await e.execute<import("./survey").DeviceAssociationTimeline>("device.association.timeline", { ...params, range });
      expect(response.ok).toBe(true);
      return response.ok ? response.result.entries.flatMap((entry) => entry.kind === "sample" ? [entry.sample] : []) : [];
    };
    expect(await samples()).toMatchObject([{ atMs: now - 2 * hour, apId: "80012", band: "wired" }]);
    expect(await samples("week")).toMatchObject([{ atMs: now - 48 * hour }, { atMs: now - 2 * hour }]);
    expect(await e.execute("device.association.timeline", { ...params, device: "not-watched" })).toEqual({
      ok: true, result: { entries: [], events: [] },
    });
    expect(await e.execute("device.association.timeline", { ...params, networkId: "not-authorized" })).toMatchObject({ ok: false });
    expect(await e.execute("device.association.timeline", { ...params, range: "month" })).toMatchObject({ ok: false, error: { code: "bad_params" } });
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileMonitoringStore } from "../monitoring/store";
import type { DeviceAssociation, MonitoringObservation, MonitoringPartition } from "../monitoring/types";
import { assessWanQuality, type WanProbeTarget } from "./quality";
import { buildWanEvidenceReport } from "./report";
import { buildWanTimeline } from "./timeline";
import { encodeWanMonitoringObservation, readWanMonitoringHistory } from "./monitoring";

const networkId = "site-a";
const window = { networkId, from: 30_000, to: 150_000, maxSampleGapMs: 30_000, correlationWindowMs: 120_000 };
const host = { kind: "host", viewpoint: "bound-agent" } as const;
const provider = { kind: "eero-cloud", viewpoint: "eero-cloud" } as const;
const roles: WanProbeTarget[] = ["gateway", "external", "external", "dns", "eero-cloud"];

function quality(at = 60_000) {
  const sample = assessWanQuality({
    networkId,
    origin: "desktop-local",
    observedAt: at,
    targets: roles.map((target, index) => ({
      target, targetId: `endpoint-${index}.invalid`, attempted: 3, received: target === "dns" ? 0 : 3,
      latencyMs: target === "dns" ? null : 12, jitterMs: target === "dns" ? null : 2,
    })),
  });
  return encodeWanMonitoringObservation(sample, host, at + 5000);
}

function row(kind: string, at: number, source: MonitoringObservation["source"], data: MonitoringObservation["data"]): MonitoringObservation {
  return { id: `${kind}:${at}`, kind, observedAt: at, collectedAt: at, source, freshness: { state: "historical" }, data };
}

function gap(from: number, to: number, feed?: string, source: MonitoringObservation["source"] = { kind: "local" }) {
  return row("gap", to, source, { from, to, ...(feed ? { feed } : {}) });
}

function partition(...observations: MonitoringObservation[]): MonitoringPartition {
  return { observations, preferences: { wanProbeViewpoint: host.viewpoint, planDownMbps: 1000 } };
}

function association(at: number, devices: DeviceAssociation[], source: MonitoringObservation["source"] = provider): MonitoringObservation {
  return {
    ...row("device-association", at, source, { scope: "watched", devices }),
    freshness: { state: "current", expiresAt: at + 90_000 },
  };
}

const attached = (eeroId: string): DeviceAssociation => ({
  deviceId: "client", inventory: "observed", connected: true, eeroId, band: "5", rssiDbm: -60,
  rxMbps: null, txMbps: null,
});
const absent: DeviceAssociation = {
  deviceId: "client", inventory: "absent", connected: null, eeroId: null,
  band: null, rssiDbm: null, rxMbps: null, txMbps: null,
};

describe("WAN MON adapter", () => {
  it("retains only in-window WAN records after reopening the site store", async () => {
    const root = await mkdtemp(join(tmpdir(), "wan-monitoring-"));
    let now = window.to;
    const options = { now: () => now, maxAgeMs: 80_000 };
    try {
      await fileMonitoringStore(root, options).update(networkId, ({ observations, preferences }) => {
        preferences.wanProbeViewpoint = host.viewpoint;
        observations.push(quality(60_000), quality(90_000));
      });
      const reopened = fileMonitoringStore(root, options);
      const retained = readWanMonitoringHistory(await reopened.read(networkId), window, "host");
      expect(retained.samples.map(({ observedAt }) => observedAt)).toEqual([90_000]);
      expect(buildWanEvidenceReport(retained).qualitySampleCount).toBe(1);
      expect((await reopened.read("site-b")).observations).toEqual([]);

      now = 170_001;
      expect((await reopened.read(networkId)).observations).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("uses only the selected site and stable source binding, validates readings and recomputes quality", () => {
    const valid = quality();
    valid.data.state = "healthy";
    const otherSite = quality(65_000);
    otherSite.data.networkId = "site-b";
    const unscoped = quality(70_000);
    delete unscoped.data.networkId;
    const malformed = quality(75_000);
    malformed.data.targets = [{ target: "dns", targetId: "bad", attempted: 3, received: 4, latencyMs: 5, jitterMs: 2 }];
    const ambiguous = quality(80_000);
    ambiguous.data.targets = [
      { target: "dns", targetId: "same", attempted: 3, received: 0, latencyMs: null, jitterMs: null },
      { target: "external", targetId: "same", attempted: 3, received: 0, latencyMs: null, jitterMs: null },
    ];
    const foreignSource = { ...quality(85_000), source: { kind: "fake" as const, viewpoint: host.viewpoint } };
    const foreignViewpoint = { ...quality(90_000), source: { ...host, viewpoint: "other-agent" } };
    const data = partition(valid, otherSite, unscoped, malformed, ambiguous, foreignSource, foreignViewpoint);
    expect(JSON.stringify(valid)).not.toContain(".invalid");
    expect(readWanMonitoringHistory(data, window, "host").samples).toMatchObject([{ observedAt: 60_000, state: "dns-only" }]);
    expect(readWanMonitoringHistory({ ...data, preferences: {} }, window, "host").samples).toEqual([]);
    expect(readWanMonitoringHistory(data, window, "fake").samples).toMatchObject([{
      observedAt: 85_000, origin: "synthetic", state: "dns-only",
    }]);
  });

  it("uses lifecycle and bound WAN gaps without importing association, speed, other probe or foreign site gaps", () => {
    const data = partition(
      quality(30_000), quality(60_000), quality(90_000), quality(120_000),
      gap(30_000, 32_000, "device-association", provider),
      gap(58_000, 62_000),
      gap(88_000, 95_000, "wan-quality", host),
      gap(118_000, 122_000, "wan-quality", { ...host, viewpoint: "other-agent" }),
      gap(118_000, 122_000, "speed"),
      { ...gap(118_000, 122_000), data: { from: 118_000, to: 122_000, networkId: "site-b" } },
    );
    const timeline = buildWanTimeline(readWanMonitoringHistory(data, window, "host"));
    expect(timeline.samples.map(({ observedAt }) => observedAt)).toEqual([30_000, 120_000]);
    expect(timeline.gaps.filter(({ reason }) => reason === "lifecycle-gap")).toEqual([
      { from: 58_000, to: 62_000, reason: "lifecycle-gap" },
      { from: 88_000, to: 95_000, reason: "lifecycle-gap" },
    ]);
    expect(timeline.incidents[0]?.ending).toBe("sampling-gap");
  });

  it("reports a watched client move between known inventory times and keeps attribution temporal", () => {
    const input = readWanMonitoringHistory(partition(
      quality(), association(55_000, [attached("eero-a")]), association(60_000, [attached("eero-b")]),
    ), window, "host");
    expect(buildWanTimeline(input).incidents[0]?.relatedEvents).toEqual([{
      networkId, observedAt: 60_000, previousObservedAt: 55_000, kind: "client-association",
      source: "monitor", deviceIds: ["client", "eero-a", "eero-b"],
      summary: "Watched client changed eero between inventory observations", attribution: "temporal-only",
    }]);
    expect(JSON.stringify(buildWanEvidenceReport(input))).not.toMatch(/client|eero-a|eero-b|site-a|bound-agent/);
  });

  it.each([
    association(65_000, [absent]),
    association(65_000, []),
    { ...association(65_000, [attached("eero-a")]), freshness: { state: "unavailable" as const, reason: "unavailable" } },
    { ...association(65_000, [attached("eero-a")]), data: { scope: "watched", devices: [{ deviceId: "client" }] } },
    gap(65_000, 70_000, "device-association", provider),
    gap(65_000, 70_000),
  ])("breaks association continuity with an unobserved interval or snapshot (%#)", (interruption) => {
    const input = readWanMonitoringHistory(partition(
      association(60_000, [attached("eero-a")]), interruption, association(75_000, [attached("eero-b")]),
    ), window, "host");
    expect(input.events).toEqual([]);
  });

  it("breaks association continuity across expiration and keeps provider viewpoints separate", () => {
    const expired = { ...association(55_000, [attached("eero-a")]), freshness: { state: "stale" as const, expiresAt: 56_000 } };
    const wrongViewpoint = association(57_000, [attached("eero-a")], { ...provider, viewpoint: "other" });
    const input = readWanMonitoringHistory(partition(expired, wrongViewpoint, association(60_000, [attached("eero-b")])), window, "host");
    expect(input.events).toEqual([]);
  });

  it("uses only explicit speed measurements from the matching scheduler and leaves plan comparison unavailable", () => {
    const data = partition(
      row("speed", 60_000, { kind: "eero-cloud" }, { downMbps: 0, upMbps: null }),
      row("speed", 65_000, { kind: "fake" }, { downMbps: 20, upMbps: 10 }),
      row("speed", 70_000, { kind: "demo" }, { downMbps: 50, upMbps: 15 }),
      row("speed", 75_000, host, { downMbps: 800, upMbps: 100 }),
      row("speed", 80_000, provider, { downMbps: 900, upMbps: 200 }),
      row("speed", 85_000, { kind: "eero-cloud" }, { downMbps: -5, upMbps: 200 }),
      row("speed-run", 90_000, { kind: "eero-cloud" }, { downMbps: 1000, upMbps: 200 }),
    );
    expect(buildWanEvidenceReport(readWanMonitoringHistory(data, window, "host")).speed).toMatchObject({
      measurementSource: "eero-cloud", viewpoint: "eero-gateway",
      download: { measurements: { count: 1, mean: 0 }, planComparison: null },
      upload: { measurements: null, planComparison: null },
    });
    expect(buildWanEvidenceReport(readWanMonitoringHistory(data, window, "fake")).speed).toMatchObject({
      measurementSource: "synthetic", viewpoint: "synthetic", download: { measurements: { mean: 20 } },
    });
    expect(buildWanEvidenceReport(readWanMonitoringHistory(data, window, "demo")).speed).toMatchObject({
      measurementSource: "synthetic", viewpoint: "synthetic", download: { measurements: { mean: 50 } },
    });
  });
});

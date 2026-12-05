import { describe, expect, it } from "vitest";
import type { WanQualitySample } from "./quality";
import { buildWanEvidenceReport, type WanSpeedSample } from "./report";
import type { WanTimelineInput } from "./timeline";

const start = Date.UTC(2026, 11, 1);
const site = "private-site"
const local: WanQualitySample = {
  networkId: site,
  observedAt: start,
  origin: "synthetic",
  state: "target-only",
  targets: [{ target: "external", targetId: "private-target", attempted: 4, received: 3, latencyMs: 30, jitterMs: 5 }],
}
const input: WanTimelineInput = {
  networkId: site,
  origin: "synthetic",
  from: start,
  to: start + 100_000,
  maxSampleGapMs: 35_000,
  correlationWindowMs: 1_000,
  samples: [],
  events: [],
}

describe("WAN evidence export", () => {
  it("keeps observed cloud replies and withholds aggregate loss for mixed limited and complete batches", () => {
    const limited: WanQualitySample = {
      ...local,
      state: "insufficient-data",
      targets: [{ target: "eero-cloud", targetId: "cloud", attempted: 1, received: 1, latencyMs: 12, jitterMs: null, limitation: "cloud-dns-unavailable" }],
    };
    const complete: WanQualitySample = {
      ...local,
      observedAt: start + 30_000,
      targets: [{ target: "eero-cloud", targetId: "cloud", attempted: 3, received: 0, latencyMs: null, jitterMs: null }],
    };
    const cloud = (samples: WanQualitySample[]) =>
      buildWanEvidenceReport({ ...input, samples }).targetSummaries.find(({ target }) => target === "eero-cloud");
    expect(cloud([limited])).toMatchObject({
      attempted: 1, received: 1, lossPercent: null, latency: { count: 1, min: 12, max: 12, mean: 12 },
    });
    expect(cloud([limited, complete])).toMatchObject({
      attempted: 4, received: 1, lossPercent: null, latency: { count: 1, min: 12, max: 12, mean: 12 },
    });
    expect(cloud([complete])).toMatchObject({ attempted: 3, received: 0, lossPercent: 100, latency: null });
  });

  it("keeps unrecognized persisted labels out of the redacted projection", () => {
    const report = buildWanEvidenceReport({
      ...input,
      samples: [{ ...local, state: "private-label" as WanQualitySample["state"] }],
    });
    expect(report.incidents).toEqual([]);
    expect(report.gaps[0]?.reason).toBe("insufficient-data");
    expect(JSON.stringify(report)).not.toContain("private-label");
  });
  it("exports UTC, probe-scoped summaries and omits private identifiers and event content", () => {
    const report = buildWanEvidenceReport({
      ...input,
      samples: [local, { ...local, networkId: "other-site" }, { ...local, origin: "desktop-local" },
        { ...local, observedAt: start + 30_000, state: "healthy", targets: [] }],
      events: [{ networkId: site, source: "configuration", kind: "configuration",
        deviceIds: ["private-device"], summary: "private-details", observedAt: start }],
    });
    expect(report.timezone).toBe("UTC")
    expect(report.probeViewpoint).toBe("synthetic")
    expect(report.qualitySampleCount).toBe(2)
    expect(report.targetSummaries.find(({ target }) => target === "external")).toMatchObject({
      attempted: 4, received: 3, lossPercent: 25,
      latency: { count: 1, min: 30, max: 30, mean: 30 },
    });
    expect(report.gaps).toHaveLength(1)
    expect(report.incidents[0]).toMatchObject({
      ending: "observed-recovery",
      recoveryObservedAt: "2026-12-01T00:00:30.000Z",
    });
    expect(JSON.stringify(report)).not.toMatch(/private-|other-site/)
  });

  it("compares speeds only for the selected site, viewpoint, and effective plan period", () => {
    const speed: WanSpeedSample = {
      networkId: site, observedAt: start + 20_000, viewpoint: "synthetic", source: "synthetic",
      downloadMbps: 80, uploadMbps: null,
    }
    const report = buildWanEvidenceReport({
      ...input,
      speedSamples: [speed, { ...speed, observedAt: start, downloadMbps: 20 },
        { ...speed, networkId: "other-site" }, { ...speed, viewpoint: "eero-gateway" },
        { ...speed, observedAt: input.to }],
      speedPlan: { networkId: site, source: "synthetic", effectiveFrom: start + 1, downloadMbps: 100, uploadMbps: 20 },
    });
    expect(report.speed.download).toEqual({
      measurements: { count: 2, min: 20, max: 80, mean: 50 },
      planComparison: {
        planSource: "synthetic", advertisedMbps: 100,
        measurements: { count: 1, min: 80, max: 80, mean: 80 }, meanPercentOfPlan: 80,
      },
    });
    expect(report.speed.upload.planComparison?.meanPercentOfPlan).toBeNull()
  });
  it("labels gateway speed measurements separately from desktop WAN reachability", () => {
    const report = buildWanEvidenceReport({
      ...input,
      origin: "desktop-local",
      speedSamples: [
        { networkId: site, observedAt: start, viewpoint: "eero-gateway", source: "eero-cloud",
          downloadMbps: 300, uploadMbps: 100 },
        { networkId: site, observedAt: start, viewpoint: "synthetic", source: "synthetic",
          downloadMbps: 500, uploadMbps: 500 },
      ],
    });
    expect(report.probeViewpoint).toBe("desktop-local")
    expect(report.speed).toMatchObject({
      viewpoint: "eero-gateway",
      measurementSource: "eero-cloud",
      download: { measurements: { count: 1, mean: 300 } },
    });
  });

});

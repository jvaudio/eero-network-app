import { describe, expect, it } from "vitest";
import { projectWanAlertMeasurements, projectWanMeasurements } from "./samples";

const external = { target: "external", attempted: 3, received: 3, latencyMs: 0, jitterMs: 0 } as const;
const failed = { attempted: 3, received: 0, latencyMs: null, jitterMs: null };
const base = { networkId: "site-a", observedAt: 20, origin: "synthetic" };
const values = (entries: ReturnType<typeof projectWanMeasurements>) =>
  Object.fromEntries(entries.map(({ metric, value }) => [metric, value]));

describe("WAN alert measurements", () => {
  it("preserves zero and keeps binary reachability scoped to each target", () => {
    expect(values(projectWanMeasurements("site-a", { ...base, targets: [
      { ...external, targetId: "one" }, { ...external, targetId: "two" },
      { ...failed, target: "dns" },
      { ...external, target: "eero-cloud" },
      { ...failed, attempted: 0, target: "gateway" },
    ] }))).toEqual({
      latencyMs: 0, jitterMs: 0, lossPercent: 0, dnsFailure: 1, eeroUnreachable: 0, gatewayUnreachable: null,
    });
  });

  it("weights external loss by attempts, uses the larger external timing values and ignores gateway timing", () => {
    const result = values(projectWanMeasurements("site-a", { ...base, targets: [
      { ...external, attempted: 5, received: 3, latencyMs: 90, jitterMs: 8 },
      { ...external, latencyMs: 40, jitterMs: 20 },
      { ...external, target: "gateway", latencyMs: 1000, jitterMs: 1000 },
    ] }));
    expect(result).toEqual({
      latencyMs: 90, jitterMs: 20, lossPercent: 25, dnsFailure: null, eeroUnreachable: null, gatewayUnreachable: 0,
    });
  });

  it("yields actual loss with no timing when both external targets fail and rejects insufficient coverage", () => {
    const failedExternal = { ...failed, target: "external" } as const;
    expect(values(projectWanMeasurements("site-a", { ...base, targets: [failedExternal, failedExternal] })))
      .toMatchObject({ latencyMs: null, jitterMs: null, lossPercent: 100 });
    expect(values(projectWanMeasurements("site-a", { ...base, targets: [external, { ...external, received: 4 }] })))
      .toMatchObject({ latencyMs: null, jitterMs: null, lossPercent: null });
    expect(values(projectWanMeasurements("site-a", { ...base, targets: [
      { ...external, targetId: "duplicate" }, { ...external, targetId: "duplicate" },
    ] }))).toMatchObject({ latencyMs: null, jitterMs: null, lossPercent: null });
    expect(projectWanMeasurements("site-b", { ...base, targets: [external, external] })).toEqual([]);
    expect(projectWanMeasurements("site-a", { ...base, observedAt: NaN, targets: [] })).toEqual([]);
  });

  it("emits chronological gaps, skips out-of-scope data and makes conflicting slots unknown", () => {
    const projected = projectWanAlertMeasurements("site-a", {
      origin: "synthetic",
      from: 10,
      to: 36,
      samples: [
        { ...base, observedAt: 35, targets: [external, external] },
        { ...base, observedAt: 11, networkId: "site-b", targets: [external, external] },
        { ...base, observedAt: 36, targets: [external, external] },
        { ...base, observedAt: 13, origin: "desktop-local", targets: [external, external] },
        { ...base, observedAt: 14, targets: [external, external] },
        { ...base, observedAt: 14, targets: [external] },
        { ...base, targets: [external, external] },
        { ...base, observedAt: 30, targets: [external, external] },
      ],
      samplingGaps: [
        { ...base, from: 19, to: 30 },
        { ...base, from: 5, to: 11 },
        { ...base, networkId: "site-b", from: 30, to: 40 },
        { ...base, origin: "desktop-local", from: 30, to: 40 },
      ],
    });
    expect(projected.filter(({ metric }) => metric === "latencyMs").map(({ at, value }) => [at, value]))
      .toEqual([[10, null], [14, null], [19, null], [30, 0], [35, 0]]);
  });
});

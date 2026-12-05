import { describe, expect, it } from "vitest";
import { inspectFloorPlan, maxFloorPlanBytes } from "./floorPlan";
import phoneExample from "./fixtures/phone-survey-v1.json";
import { compareSurveys, exportSurveyComparison, parsePhoneSurveyCapture, surveyRunSchema, surveyUnits } from "./survey";

// A synthetic 1×1 PNG. The same pixel frame is shared by both fixture runs.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOpEAAAAASUVORK5CYII=", "base64");
const points = [
  { id: "hall", label: "Hall", x: 0.30, y: 0.48 },
  { id: "study", label: "Study", x: 0.48, y: 0.10 },
];

function sample(pointId: string, hour: number, minute: number, measurement: { signalDbm?: number; latencyMs?: number }) {
  return { pointId, at: `2026-12-04T${hour}:${String(minute).padStart(2, "0")}:00Z`, ...measurement };
}

function demoRuns() {
  const base = {
    networkId: "demo-site",
    floorPlanDigest: inspectFloorPlan(png).digest,
    points,
  };
  const capture = {
    version: 1,
    method: "manual",
    provenance: "synthetic",
    instrument: "Demo handset",
    procedure: "Stationary for 20 seconds at each marked point",
    units: surveyUnits,
  };
  const before = surveyRunSchema.parse({
    ...base, id: "before", label: "Baseline",
    placements: [{ nodeId: "demo-site/eero/north", x: 0.1, y: 0.1 }],
    capture: { ...capture, samples: [
      sample("hall", 16, 0, { signalDbm: -81 }),
      sample("hall", 16, 1, { signalDbm: -79 }),
      sample("study", 16, 2, { latencyMs: 47 }),
    ] },
  });
  const after = surveyRunSchema.parse({
    ...base, id: "after", label: "After moving the node",
    placements: [{ nodeId: "demo-site/eero/north", x: 0.35, y: 0.45 }],
    capture: { ...capture, samples: [
      sample("hall", 17, 0, { signalDbm: -66 }),
      sample("hall", 17, 1, { signalDbm: -67 }),
      sample("hall", 17, 2, { signalDbm: -61 }),
      sample("study", 17, 3, { signalDbm: -69 }),
    ] },
  });
  return { before, after };
}

describe("local PNG floor plans", () => {
  it("records dimensions and stable file identity without a path", () => {
    const image = inspectFloorPlan(png);
    expect(image).toEqual({ digest: expect.stringMatching(/^[a-f0-9]{64}$/), width: 1, height: 1, mediaType: "image/png" });
    expect(inspectFloorPlan(new Uint8Array(png))).toEqual(image);
  });

  it("rejects an unsupported type, out-of-bounds dimensions and excessive file size", () => {
    expect(() => inspectFloorPlan(Buffer.from("<svg></svg>"))).toThrow("PNG");
    const tooManyPixels = Buffer.from(png);
    tooManyPixels.writeUInt32BE(4096, 16);
    tooManyPixels.writeUInt32BE(4096, 20);
    expect(() => inspectFloorPlan(tooManyPixels)).toThrow("dimensions");
    expect(() => inspectFloorPlan(new Uint8Array(maxFloorPlanBytes + 1))).toThrow("8 MiB");
  });
});

describe("before and after surveys", () => {
  it("compares medians for paired measurements and describes the node movement", () => {
    const { before, after } = demoRuns();
    expect(compareSurveys(before, after)).toEqual({
      comparable: true,
      points: [{ pointId: "hall", x: 0.30, y: 0.48, measurements: {
        signalDbm: { before: -80, beforeCount: 2, after: -66, afterCount: 3, delta: 14 },
      } }],
      placementChanges: [{ nodeId: "demo-site/eero/north", before: { x: 0.1, y: 0.1 }, after: { x: 0.35, y: 0.45 } }],
    });
  });

  it("keeps network, floor plan, capture conditions, time and location boundaries", () => {
    const { before, after } = demoRuns();
    expect(compareSurveys(before, { ...after, networkId: "other-site" })).toMatchObject({ reason: "different-plan" });
    expect(compareSurveys(before, { ...after, floorPlanDigest: "a".repeat(64) })).toMatchObject({ reason: "different-plan" });
    expect(compareSurveys(before, before)).toMatchObject({ reason: "same-run" });
    expect(compareSurveys(before, { ...after, capture: { ...after.capture, procedure: "While walking" } })).toMatchObject({ reason: "different-protocol" });
    expect(compareSurveys(after, before)).toMatchObject({ reason: "overlapping-captures" });
    expect(compareSurveys(before, { ...after, points: after.points.map((point) => ({ ...point, x: 0.99 })) }))
      .toMatchObject({ reason: "no-common-measurements" });
  });

  it("exports units, method, times and provenance without the plan or topology IDs", () => {
    const { before, after } = demoRuns();
    const report = exportSurveyComparison(before, after);
    expect(report).toMatchObject({
      version: 1,
      units: surveyUnits,
      before: { method: "manual", provenance: "synthetic", from: "2026-12-04T16:00:00.000Z" },
      after: { method: "manual", provenance: "synthetic", from: "2026-12-04T17:00:00.000Z" },
      points: [{ point: 1, measurements: { signalDbm: { delta: 14 } } }],
    });
    const exported = JSON.stringify(report);
    expect(exported).not.toContain(before.floorPlanDigest);
    expect(exported).not.toContain(before.networkId);
    expect(exported).not.toContain("hall");
  });
});

describe("v1 phone survey capture", () => {
  it("loads the documented fixture against configured point IDs", () => {
    expect(parsePhoneSurveyCapture(JSON.stringify(phoneExample), points)).toEqual(phoneExample);
    const handEntered = { ...phoneExample, provenance: "operator-entered" };
    expect(parsePhoneSurveyCapture(JSON.stringify(handEntered), points)).toEqual(handEntered);
  });

  it("rejects an entire file for an unmatched ID, unknown field, wrong unit or absent measurement", () => {
    const validate = (input: unknown) => parsePhoneSurveyCapture(JSON.stringify(input), points);
    const first = phoneExample.samples[0]!;
    expect(() => validate({ ...phoneExample, samples: [first, { ...first, pointId: "garage" }] })).toThrow("Unknown measurement point");
    expect(() => validate({ ...phoneExample, samples: [{ ...first, bssid: "private" }] })).toThrow("bssid");
    expect(() => validate({ ...phoneExample, units: { ...surveyUnits, signalDbm: "dB" } })).toThrow("signalDbm");
    expect(() => validate({ ...phoneExample, samples: [{ pointId: "hall", at: first.at }] })).toThrow("at least one measurement");
    expect(() => validate({ ...phoneExample, samples: [first, first] })).toThrow("Duplicate point");
    expect(() => validate({ ...phoneExample, method: "manual" })).toThrow("phone-import");
    expect(() => validate({ ...phoneExample, version: 2 })).toThrow();
    expect(() => parsePhoneSurveyCapture(" ".repeat(1024 * 1024 + 1), points)).toThrow("1 MiB");
  });
});

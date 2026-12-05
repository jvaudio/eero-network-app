import { z } from "zod";

export const surveyUnits = {
  signalDbm: "dBm",
  downloadMbps: "Mbps",
  uploadMbps: "Mbps",
  latencyMs: "ms",
} as const;

export type SurveyMetric = keyof typeof surveyUnits;
const metrics = Object.keys(surveyUnits) as SurveyMetric[];
const maxSamples = 2_000;
const pointId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const label = z.string().trim().min(1).max(120);
const coordinate = z.number().min(0).max(1);
const timestamp = z.iso.datetime();

const sampleSchema = z.strictObject({
  pointId,
  at: timestamp,
  signalDbm: z.number().min(-127).max(0).optional(),
  downloadMbps: z.number().nonnegative().optional(),
  uploadMbps: z.number().nonnegative().optional(),
  latencyMs: z.number().nonnegative().optional(),
}).refine((sample) => metrics.some((metric) => sample[metric] !== undefined), "A sample needs at least one measurement");

const unitsSchema = z.strictObject({
  signalDbm: z.literal(surveyUnits.signalDbm),
  downloadMbps: z.literal(surveyUnits.downloadMbps),
  uploadMbps: z.literal(surveyUnits.uploadMbps),
  latencyMs: z.literal(surveyUnits.latencyMs),
});

export const surveyCaptureSchema = z.strictObject({
  version: z.literal(1),
  method: z.enum(["manual", "phone-import"]),
  provenance: z.enum(["operator-entered", "phone-reported", "synthetic"]),
  instrument: label,
  procedure: z.string().trim().min(1).max(500),
  units: unitsSchema,
  samples: z.array(sampleSchema).min(1).max(maxSamples),
}).superRefine((capture, ctx) => {
  if (capture.method === "manual" && capture.provenance === "phone-reported") {
    ctx.addIssue({ code: "custom", path: ["provenance"], message: "Provenance and collection method must agree" });
  }
  const seen = new Map<string, Set<number>>();
  for (const [index, sample] of capture.samples.entries()) {
    const times = seen.get(sample.pointId) ?? new Set<number>();
    const time = Date.parse(sample.at);
    if (times.has(time)) {
      ctx.addIssue({ code: "custom", path: ["samples", index, "at"], message: "Duplicate point and sample time" });
    }
    times.add(time);
    seen.set(sample.pointId, times);
  }
});

export type SurveyCapture = z.infer<typeof surveyCaptureSchema>;
type Sample = z.infer<typeof sampleSchema>;

const pointSchema = z.strictObject({ id: pointId, label, x: coordinate, y: coordinate });
const placementSchema = z.strictObject({ nodeId: z.string().min(1).max(200), x: coordinate, y: coordinate });

export const surveyRunSchema = z.strictObject({
  id: pointId,
  networkId: z.string().min(1).max(200),
  floorPlanDigest: z.string().regex(/^[0-9a-f]{64}$/),
  label,
  points: z.array(pointSchema).min(1).max(maxSamples),
  placements: z.array(placementSchema).min(1).max(maxSamples),
  capture: surveyCaptureSchema,
}).superRefine((run, ctx) => {
  const points = new Set(run.points.map((point) => point.id));
  const nodes = new Set(run.placements.map((placement) => placement.nodeId));
  if (points.size !== run.points.length) {
    ctx.addIssue({ code: "custom", path: ["points"], message: "Measurement point IDs must be unique" });
  }
  if (nodes.size !== run.placements.length) {
    ctx.addIssue({ code: "custom", path: ["placements"], message: "Each node may be placed once per survey" });
  }
  for (const [index, sample] of run.capture.samples.entries()) {
    if (!points.has(sample.pointId)) {
      ctx.addIssue({ code: "custom", path: ["capture", "samples", index, "pointId"], message: "Unknown measurement point" });
    }
  }
});

export type SurveyRun = z.infer<typeof surveyRunSchema>;

const phoneCaptureSchema = z.intersection(
  surveyCaptureSchema,
  z.object({ method: z.literal("phone-import") }),
);

/** Validates the complete document against the selected run before returning any measurements. */
export function parsePhoneSurveyCapture(json: string, points: readonly SurveyRun["points"][number][]): SurveyCapture {
  if (Buffer.byteLength(json, "utf8") > 1024 * 1024) {
    throw new Error("The phone survey file exceeds 1 MiB");
  }
  const capture = phoneCaptureSchema.parse(JSON.parse(json));
  const pointIds = new Set(points.map((point) => point.id));
  const unknown = capture.samples.find(({ pointId }) => !pointIds.has(pointId));
  if (unknown) throw new Error(`Unknown measurement point: ${unknown.pointId}`);
  return capture;
}

export type SurveyMeasurement = {
  before: number;
  beforeCount: number;
  after: number;
  afterCount: number;
  delta: number;
};

type PointComparison = {
  pointId: string;
  x: number;
  y: number;
  measurements: Partial<Record<SurveyMetric, SurveyMeasurement>>;
};

type Placement = Pick<SurveyRun["placements"][number], "x" | "y">;
type PlacementChange = { nodeId: string; before: Placement | null; after: Placement | null };

export type SurveyComparison =
  | { comparable: true; points: PointComparison[]; placementChanges: PlacementChange[] }
  | { comparable: false; reason: "same-run" | "different-plan" | "different-protocol" | "overlapping-captures" | "no-common-measurements" };

function samplesByPoint(samples: Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) {
    const group = groups.get(sample.pointId);
    if (group) group.push(sample);
    else groups.set(sample.pointId, [sample]);
  }
  return groups;
}

function measure(samples: Sample[], metric: SurveyMetric) {
  const values = samples.flatMap((sample) => sample[metric] ?? []).sort((a, b) => a - b);
  const upper = values[Math.floor(values.length / 2)];
  if (upper === undefined) return null;
  const lower = values[Math.floor((values.length - 1) / 2)] ?? upper;
  return { median: lower + (upper - lower) / 2, count: values.length };
}

const samePosition = (before: Placement | undefined, after: Placement | undefined) =>
  before && after && before.x === after.x && before.y === after.y;

export function compareSurveys(before: SurveyRun, after: SurveyRun): SurveyComparison {
  if (before.networkId !== after.networkId || before.floorPlanDigest !== after.floorPlanDigest) {
    return { comparable: false, reason: "different-plan" };
  }
  if (before.id === after.id) return { comparable: false, reason: "same-run" };
  const previous = before.capture;
  const current = after.capture;
  if (previous.method !== current.method || previous.provenance !== current.provenance
      || previous.instrument !== current.instrument || previous.procedure !== current.procedure) {
    return { comparable: false, reason: "different-protocol" };
  }
  if (Math.max(...previous.samples.map(({ at }) => Date.parse(at)))
      >= Math.min(...current.samples.map(({ at }) => Date.parse(at)))) {
    return { comparable: false, reason: "overlapping-captures" };
  }
  const beforeSamples = samplesByPoint(previous.samples);
  const afterSamples = samplesByPoint(current.samples);
  const afterPoints = new Map(after.points.map((point) => [point.id, point]));
  const points: PointComparison[] = [];
  for (const point of before.points) {
    if (!samePosition(point, afterPoints.get(point.id))) continue;
    const measurements: PointComparison["measurements"] = {};
    for (const metric of metrics) {
      const first = measure(beforeSamples.get(point.id) ?? [], metric);
      const second = measure(afterSamples.get(point.id) ?? [], metric);
      if (first && second) {
        measurements[metric] = {
          before: first.median,
          beforeCount: first.count,
          after: second.median,
          afterCount: second.count,
          delta: second.median - first.median,
        };
      }
    }
    if (Object.keys(measurements).length > 0) {
      points.push({ pointId: point.id, x: point.x, y: point.y, measurements });
    }
  }
  if (points.length === 0) return { comparable: false, reason: "no-common-measurements" };

  const previousNodes = new Map(before.placements.map(({ nodeId, x, y }) => [nodeId, { x, y }]));
  const currentNodes = new Map(after.placements.map(({ nodeId, x, y }) => [nodeId, { x, y }]));
  const placementChanges: PlacementChange[] = [];
  for (const nodeId of new Set([...previousNodes.keys(), ...currentNodes.keys()])) {
    const from = previousNodes.get(nodeId);
    const to = currentNodes.get(nodeId);
    if (!samePosition(from, to)) placementChanges.push({ nodeId, before: from ?? null, after: to ?? null });
  }
  return { comparable: true, points, placementChanges };
}

/** Portable comparison without image bytes, network identifiers, or topology identifiers. */
export function exportSurveyComparison(before: SurveyRun, after: SurveyRun) {
  const comparison = compareSurveys(before, after);
  if (!comparison.comparable) return comparison;

  const captureDetails = ({ capture }: SurveyRun) => {
    const times = capture.samples.map(({ at }) => Date.parse(at));
    return {
      method: capture.method,
      provenance: capture.provenance,
      instrument: capture.instrument,
      procedure: capture.procedure,
      from: new Date(Math.min(...times)).toISOString(),
      to: new Date(Math.max(...times)).toISOString(),
    };
  };

  return {
    comparable: true as const,
    version: 1 as const,
    units: surveyUnits,
    before: captureDetails(before),
    after: captureDetails(after),
    points: comparison.points.map(({ x, y, measurements }, index) => ({ point: index + 1, x, y, measurements })),
    placementChanges: comparison.placementChanges.map(({ before, after }, index) => ({ node: index + 1, before, after })),
  };
}

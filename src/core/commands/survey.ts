import { z } from "zod";
import { CommandError } from "../errors";
import { POLL } from "../poll";
import { inspectFloorPlan, maxFloorPlanBytes } from "../rf/floorPlan";
import { readAssociationData } from "../rf/monitoring";
import { projectAssociationHistory, type AssociationTimelineEntry, type RoamingHistoryEvent, type RoamingObservation } from "../rf/roaming";
import { compareSurveys, exportSurveyComparison, parsePhoneSurveyCapture, surveyRunSchema } from "../rf/survey";
import { defineCommand, type AnyCommand } from "../spec";

export type DeviceRoamingResult =
  | { status: "available"; events: RoamingHistoryEvent[] }
  | { status: "no-observations" };

export type DeviceAssociationTimeline = { entries: AssociationTimelineEntry[]; events: RoamingHistoryEvent[] };

const demoRoamingDevice = "024d55100001";
const demoRoamingNetwork = "4821907";
const minute = 60_000;
const hour = 60 * minute;
const day = 1_440 * minute;
const deviceId = z.string().min(1).max(200);

function demoAssociationData(networkId: string, deviceId: string, now: number) {
  if (networkId !== demoRoamingNetwork || deviceId !== demoRoamingDevice) return null;
  // Keep generated sample timestamps stable across routine timeline refreshes.
  const base = Math.floor(now / hour) * hour - 9 * minute;
  const scope = { networkId, deviceId, provenance: "demo" } as const;
  const readings = (offset: number, fields: Partial<RoamingObservation> = {}): RoamingObservation => ({
    ...scope,
    kind: "observation",
    atMs: base + offset * minute,
    status: "connected",
    apId: "80011",
    band: "5",
    signalDbm: -76,
    rxMbps: 360,
    txMbps: 290,
    ...fields,
  });
  const office = { apId: "80012", band: "6", signalDbm: -55, rxMbps: 720, txMbps: 600 } as const;
  return projectAssociationHistory([
    readings(0),
    readings(1, office),
    readings(2, { status: "offline" }),
    readings(3, office),
    { ...scope, kind: "gap", fromMs: base + 4 * minute, toMs: base + 6 * minute, reason: "Demo collector paused" },
    readings(6, office),
  ], { ...scope, maxIntervalMs: 2 * minute });
}

function inspectSurveyPng(base64: string) {
  try {
    return inspectFloorPlan(Buffer.from(base64, "base64"));
  } catch (error) {
    throw new CommandError("bad_params", error instanceof Error ? error.message : "This floor plan cannot be opened.");
  }
}

export const commands: AnyCommand[] = [
  defineCommand({
    id: "survey.plan.inspect",
    label: "Check floor plan",
    description: "Checks a local base64 PNG image's size, dimensions and content digest for a coverage survey.",
    params: z.object({ base64: z.base64().max(4 * Math.ceil(maxFloorPlanBytes / 3)) }),
    effect: "query",
    scope: "app",
    run: async (_ctx, { base64 }) => inspectSurveyPng(base64),
  }),
  defineCommand({
    id: "survey.capture.import",
    label: "Validate phone survey capture",
    description: "Validates a v1 JSON capture against the floor plan's local measurement point IDs.",
    params: z.object({
      json: z.string().max(1024 * 1024),
      points: surveyRunSchema.shape.points,
    }),
    effect: "query",
    scope: "app",
    run: async (_ctx, { json, points }) => {
      try {
        return parsePhoneSurveyCapture(json, points);
      } catch (error) {
        if (error instanceof SyntaxError) throw new CommandError("bad_params", "Choose a valid JSON capture.");
        if (error instanceof z.ZodError) {
          const issue = error.issues[0];
          const field = issue?.path.join(".");
          throw new CommandError("bad_params", field ? `Check ${field} in the v1 capture file.` : "The file must match the v1 capture format.");
        }
        throw new CommandError("bad_params", error instanceof Error ? error.message : "The capture cannot be opened.");
      }
    },
  }),
  defineCommand({
    id: "survey.run.validate",
    label: "Validate coverage survey",
    description: "Validates one annotated survey run before adding it to a comparison.",
    params: z.object({ run: surveyRunSchema }),
    effect: "query",
    scope: "app",
    run: async (_ctx, { run }) => run,
  }),
  defineCommand({
    id: "survey.compare",
    label: "Compare coverage surveys",
    description: "Pairs measurements at unchanged points and returns a comparison and portable export.",
    params: z.object({ before: surveyRunSchema, after: surveyRunSchema }),
    effect: "query",
    scope: "app",
    run: async (_ctx, { before, after }) => ({
      comparison: compareSurveys(before, after),
      report: exportSurveyComparison(before, after),
    }),
  }),
  defineCommand({
    id: "device.roaming.history",
    label: "Read device roaming history",
    description: "Shows snapshot bounds for inferred roaming and identifies unobserved intervals.",
    params: z.object({ device: deviceId }),
    effect: "query",
    poll: POLL.network,
    run: async (ctx, { device }): Promise<DeviceRoamingResult> => {
      const source = ctx.backend.kind === "demo" ? "demo" : ctx.backend.fake ? "fake" : "eero-cloud";
      const { observations } = await ctx.monitoring.read(ctx.net);
      const now = ctx.now();
      const association = readAssociationData(observations, { networkId: ctx.net, deviceId: device, source, now });
      if (association) return { status: "available", events: association.history };
      if (source !== "demo") return { status: "no-observations" };
      return { status: "available", events: demoAssociationData(ctx.net, device, now)?.history ?? [] };
    },
  }),
  defineCommand({
    id: "device.association.timeline",
    label: "Read client connection history",
    description: "Reads client association samples and collection gaps from the selected network's local monitoring history.",
    params: z.object({ device: deviceId, range: z.enum(["day", "week"]).optional() }),
    effect: "query",
    poll: POLL.network,
    run: async (ctx, { device, range }): Promise<DeviceAssociationTimeline> => {
      const source = ctx.backend.kind === "demo" ? "demo" : ctx.backend.fake ? "fake" : "eero-cloud";
      const { observations } = await ctx.monitoring.read(ctx.net);
      const now = ctx.now();
      const from = now - (range === "week" ? 7 : 1) * day;
      const association = readAssociationData(observations, { networkId: ctx.net, deviceId: device, source, now })
        ?? (source === "demo" ? demoAssociationData(ctx.net, device, now) : null);
      const entries = association?.timeline.filter((entry) => entry.kind === "sample" ? entry.sample.atMs >= from : entry.endMs > from) ?? [];
      const events = association?.history.filter(({ kind, endMs }) => kind === "gap" ? endMs > from : endMs >= from) ?? [];
      return { entries, events };
    },
  }),
];

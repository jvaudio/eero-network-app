import { z } from "zod";
import { CommandError } from "../errors";
import { POLL } from "../poll";
import { inspectFloorPlan, maxFloorPlanBytes } from "../rf/floorPlan";
import { hasAssociationStore, readAssociationHistory } from "../rf/monitoring";
import { inferRoamingHistory, type RoamingHistoryEvent, type RoamingObservation } from "../rf/roaming";
import { compareSurveys, exportSurveyComparison, parsePhoneSurveyCapture, surveyRunSchema } from "../rf/survey";
import { defineCommand, type AnyCommand } from "../spec";

export type DeviceRoamingResult =
  | { status: "available"; events: RoamingHistoryEvent[] }
  | { status: "collector-unavailable" | "no-observations" };

const demoRoamingDevice = "024d55100001";
const demoRoamingNetwork = "4821907";
const minute = 60_000;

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
    params: z.object({ device: z.string().min(1).max(200) }),
    effect: "query",
    poll: POLL.network,
    run: async (ctx, { device }): Promise<DeviceRoamingResult> => {
      const source = ctx.backend.kind === "demo" ? "demo" : ctx.backend.fake ? "fake" : "eero-cloud";
      if (hasAssociationStore(ctx)) {
        const { observations } = await ctx.monitoring.read(ctx.net);
        const events = readAssociationHistory(observations, {
          networkId: ctx.net, deviceId: device, source, now: ctx.now(),
        });
        if (events) return { status: "available", events };
        if (source !== "demo") return { status: "no-observations" };
      }
      if (source !== "demo") return { status: "collector-unavailable" };
      if (ctx.net !== demoRoamingNetwork || device !== demoRoamingDevice) return { status: "available", events: [] };
      const base = Math.floor(ctx.now() / minute) * minute - 9 * minute;
      const scope = { networkId: ctx.net, deviceId: device, provenance: "demo" } as const;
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
      return {
        status: "available",
        events: inferRoamingHistory([
          readings(0),
          readings(1, office),
          readings(2, { status: "offline" }),
          readings(3, office),
          { ...scope, kind: "gap", fromMs: base + 4 * minute, toMs: base + 6 * minute, reason: "Demo collector paused" },
          readings(6, office),
        ], { ...scope, maxIntervalMs: 2 * minute }),
      };
    },
  }),
];

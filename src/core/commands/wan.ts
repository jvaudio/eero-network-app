import { z } from "zod";
import { type CommandContext, defineCommand } from "../spec";
import { demoWanHistory } from "../wan/demo";
import { WAN_PROBE_LIMITS, type WanQualityState } from "../wan/quality";
import { buildWanEvidenceReport } from "../wan/report";
import { buildWanTimeline } from "../wan/timeline";

export type WanRange = "hour" | "day";
export type WanReportInput = Parameters<typeof buildWanEvidenceReport>[0];

export type WanHistoryResult = {
  networkId: string;
  range: WanRange;
  availability: "synthetic" | "recorded" | "unavailable";
  latestSample: { observedAt: number; state: WanQualityState } | null;
  timeline: Pick<ReturnType<typeof buildWanTimeline>, "incidents" | "events" | "gaps">;
  evidence: ReturnType<typeof buildWanEvidenceReport>;
};

const HOUR_MS = 3_600_000;
const params = z.object({
  range: z.enum(["hour", "day"]).default("hour").describe("Last hour or last 24 hours."),
});

async function readWanHistory(ctx: CommandContext, range: WanRange): Promise<{
  availability: WanHistoryResult["availability"];
  input: WanReportInput;
}> {
  const to = ctx.now();
  const window = {
    networkId: ctx.net,
    from: to - (range === "hour" ? HOUR_MS : 24 * HOUR_MS),
    to,
    maxSampleGapMs: WAN_PROBE_LIMITS.cadenceMs,
    correlationWindowMs: 120_000,
  };
  if (ctx.backend.kind === "demo") {
    return { availability: "synthetic", input: demoWanHistory(window) };
  }
  return { availability: "unavailable", input: { ...window, origin: "desktop-local", samples: [], events: [] } };
}

const history = defineCommand({
  id: "wan.history",
  label: "WAN quality history",
  description: "WAN observations, incident timing, related events and sampling gaps for the selected network.",
  icon: "activity",
  params,
  effect: "query",
  scope: "network",
  async run(ctx, { range }): Promise<WanHistoryResult> {
    const { availability, input } = await readWanHistory(ctx, range);
    const { samples, incidents, events, gaps } = buildWanTimeline(input);
    const latest = samples.at(-1);
    return {
      networkId: input.networkId,
      range,
      availability,
      latestSample: latest ? { observedAt: latest.observedAt, state: latest.state } : null,
      timeline: { incidents, events, gaps },
      evidence: buildWanEvidenceReport(input),
    };
  },
});

const evidenceExport = defineCommand({
  id: "wan.evidence.export",
  label: "Export ISP evidence",
  description: "Redacted WAN measurement summaries, gaps and incident timing for the selected network.",
  icon: "download",
  params,
  effect: "query",
  scope: "network",
  async run(ctx, { range }): Promise<WanHistoryResult["evidence"]> {
    const { input } = await readWanHistory(ctx, range);
    return buildWanEvidenceReport(input);
  },
});

export const commands = [history, evidenceExport];

import { z } from "zod";
import { MONITORING_INTERVAL_MS } from "../monitoring/source";
import { POLL } from "../poll";
import { type CommandContext, defineCommand } from "../spec";
import { demoWanHistory } from "../wan/demo";
import { readWanMonitoringHistory } from "../wan/monitoring";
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
  const kind = ctx.backend.kind === "demo" ? "demo" : ctx.backend.fake ? "fake" : "host";
  const partition = await ctx.monitoring.read(ctx.net);
  const input = readWanMonitoringHistory(partition, {
    ...window,
    maxSampleGapMs: kind === "host" ? window.maxSampleGapMs : MONITORING_INTERVAL_MS * 1.5,
  }, kind);
  if (input.samples.length > 0) {
    return { availability: kind === "host" ? "recorded" : "synthetic", input };
  }
  if (kind === "demo") {
    return { availability: "synthetic", input: demoWanHistory(window) };
  }
  return { availability: "unavailable", input };
}

const history = defineCommand({
  id: "wan.history",
  label: "WAN quality history",
  description: "WAN observations, incident timing, related events and sampling gaps for the selected network.",
  icon: "activity",
  params,
  effect: "query",
  scope: "network",
  poll: POLL.network,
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

import { z } from "zod";
import { CommandError } from "../errors";
import { MONITORING_INTERVAL_MS } from "../monitoring/source";
import { POLL } from "../poll";
import { type CommandContext, defineCommand } from "../spec";
import { configHistory, configTimelineEvents, retainedConfigSnapshots } from "../wan/configHistory";
import { demoWanHistory } from "../wan/demo";
import { desktopWanBinding, usesDesktopWanCadence } from "../wan/desktopBinding";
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
  configuration: ReturnType<typeof configHistory>;
};

const HOUR_MS = 3_600_000;
const params = z.object({
  range: z.enum(["hour", "day"]).default("hour").describe("Last hour or last 24 hours."),
});

const monitoringKind = (ctx: CommandContext) => ctx.backend.kind === "demo" ? "demo" : ctx.backend.fake ? "fake" : "host";

async function readWanHistory(ctx: CommandContext, range: WanRange): Promise<{
  availability: WanHistoryResult["availability"];
  input: WanReportInput;
  configuration: WanHistoryResult["configuration"];
  canShowCurrent: boolean;
}> {
  const to = ctx.now();
  const window = {
    networkId: ctx.net,
    from: to - (range === "hour" ? HOUR_MS : 24 * HOUR_MS),
    to,
    maxSampleGapMs: WAN_PROBE_LIMITS.cadenceMs,
    correlationWindowMs: 120_000,
  };
  const kind = monitoringKind(ctx);
  const partition = await ctx.monitoring.read(ctx.net);
  const snapshots = retainedConfigSnapshots(partition, ctx.net, kind === "host" ? "eero-cloud" : kind, to);
  const configuration = configHistory(snapshots);
  const configurationEvents = configTimelineEvents(ctx.net, configuration);
  const input: WanReportInput = readWanMonitoringHistory(partition, {
    ...window,
    maxSampleGapMs: kind === "host" && !usesDesktopWanCadence(partition.preferences)
      ? window.maxSampleGapMs : MONITORING_INTERVAL_MS * 1.5,
  }, kind);
  input.events = [...input.events, ...configurationEvents];
  const { planMbps, planEffectiveFrom } = await ctx.settings.get();
  const current = planMbps[ctx.net];
  const baseline = planEffectiveFrom?.[ctx.net];
  if (current && baseline && current.down === baseline.down && current.up === baseline.up &&
      Number.isSafeInteger(baseline.at) && baseline.at >= 0 && baseline.at <= to) {
    input.speedPlan = {
      networkId: ctx.net,
      source: kind === "host" ? "subscriber-entered" : "synthetic",
      effectiveFrom: baseline.at,
      downloadMbps: current.down,
      uploadMbps: current.up,
    };
  }
  if (input.samples.length > 0) {
    const canShowCurrent = kind !== "host" || (partition.preferences.enabled === true && !!desktopWanBinding(partition.preferences));
    return { availability: kind === "host" ? "recorded" : "synthetic", input, configuration, canShowCurrent };
  }
  if (kind === "demo") {
    const demo = demoWanHistory(window);
    return {
      availability: "synthetic", configuration, canShowCurrent: true,
      input: {
        ...demo,
        events: [...demo.events, ...input.events],
        samplingGaps: [...(demo.samplingGaps ?? []), ...(input.samplingGaps ?? [])],
        speedSamples: input.speedSamples?.length ? input.speedSamples : demo.speedSamples,
        speedPlan: input.speedPlan ?? demo.speedPlan,
      },
    };
  }
  return { availability: "unavailable", input, configuration, canShowCurrent: false };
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
    const { availability, input, configuration, canShowCurrent } = await readWanHistory(ctx, range);
    const { samples, incidents, events, gaps } = buildWanTimeline(input);
    const latest = samples.at(-1);
    const covered = latest && (input.origin === "synthetic" || (
      input.to - latest.observedAt < input.maxSampleGapMs &&
      !input.samplingGaps?.some((gap) => gap.from >= latest.observedAt && gap.from <= input.to && gap.to >= input.to)
    ));
    const current = canShowCurrent && covered
      ? latest : undefined;
    return {
      networkId: input.networkId,
      range,
      availability,
      latestSample: current ? { observedAt: current.observedAt, state: current.state } : null,
      timeline: { incidents, events, gaps },
      evidence: buildWanEvidenceReport(input),
      configuration,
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

const configSnapshot = defineCommand({
  id: "wan.config.snapshot",
  label: "Get retained recovery snapshot",
  description: "Returns a password-free local recovery snapshot for the selected network and exact observation time. Contains local configuration identifiers.",
  icon: "download",
  params: z.object({ observedAt: z.int().nonnegative() }),
  effect: "query",
  scope: "network",
  access: "full",
  async run(ctx, { observedAt }) {
    const kind = monitoringKind(ctx);
    const snapshots = retainedConfigSnapshots(await ctx.monitoring.read(ctx.net), ctx.net, kind === "host" ? "eero-cloud" : kind, ctx.now());
    const snapshot = snapshots.find((row) => row.observedAt === observedAt);
    if (!snapshot) throw new CommandError("bad_params", "The selected recovery snapshot is unavailable for this network.");
    return snapshot.snapshot;
  },
});

export const commands = [history, evidenceExport, configSnapshot];

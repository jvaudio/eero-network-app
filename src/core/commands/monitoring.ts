import { z } from "zod";
import { CommandError } from "../errors";
import { toCsv } from "../format";
import { desktopProbeLabels, outageHistory, presenceHistory } from "../monitoring/events";
import { billingPreferences, dailyUsage, dataAllowance, weeklyEvents } from "../monitoring/report";
import { watchedDeviceIds } from "../monitoring/source";
import { speedSettings } from "../monitoring/speed";
import type { MonitoringData, MonitoringObservation, MonitoringPartition } from "../monitoring/types";
import { type AnyCommand, type CommandContext, defineCommand, ref } from "../spec";
import { desktopProbeGap } from "../monitoring/desktopGap";
import { desktopWanBinding } from "../wan/desktopBinding";
import { desktopReachabilityObservations, WAN_PROBE_VIEWPOINT_PREFERENCE, WAN_QUALITY_FEED } from "../wan/monitoring";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const historyClearMessage = "Clear this network’s local monitoring history? Monitoring settings and device notes stay saved.";
const boundedInt = (min: number, max: number) => z.number().int().min(min).max(max);

function prefsOf(prefs: MonitoringData) {
  return {
    enabled: prefs.enabled === true,
    retentionDays: typeof prefs.retentionDays === "number" ? prefs.retentionDays : 30,
    speedIntervalHours: speedSettings(prefs).intervalHours,
    ...billingPreferences(prefs),
  };
}

function devicesOf(preferences: MonitoringData) {
  const watched = new Set(watchedDeviceIds(preferences));
  const stored = preferences.deviceNotes;
  const notes = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  return [...new Set([...watched, ...Object.keys(notes)])].map((id) => ({
    id,
    note: typeof notes[id] === "string" ? notes[id] : "",
    watched: watched.has(id),
  }));
}

function history(partition: MonitoringPartition, now: number, desktopSite: string | undefined) {
  const settings = prefsOf(partition.preferences);
  const selected = desktopSite === undefined ? undefined : partition.preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
  const closedViews = new Map<string, number>();
  if (desktopSite !== undefined) {
    for (const row of partition.observations) {
      if (row.kind === "gap" && row.source.kind === "host" && row.source.viewpoint &&
          row.data.feed === WAN_QUALITY_FEED && row.data.networkId === desktopSite &&
          row.data.bindingEnded === true && row.collectedAt <= now) {
        const latest = closedViews.get(row.source.viewpoint) ?? -Infinity;
        closedViews.set(row.source.viewpoint, Math.max(latest, row.observedAt));
      }
    }
  }
  const observations = partition.observations.filter((row) => row.source.kind !== "host" &&
    (desktopSite === undefined || (row.source.kind !== "demo" && row.source.kind !== "fake")));
  const outage = outageHistory(observations, now);
  if (desktopSite !== undefined) {
    for (const [view, closedAt] of closedViews) {
      if (view === selected) continue;
      const history = desktopReachabilityObservations(partition, desktopSite, closedAt, view);
      outage.intervals.push(...outageHistory(history, closedAt).intervals);
    }
    if (typeof selected === "string") {
      const history = desktopReachabilityObservations(partition, desktopSite, now, selected);
      const desktop = outageHistory(history, now);
      const hostActive = settings.enabled && desktopWanBinding(partition.preferences)?.viewpoint === selected;
      outage.intervals.push(...desktop.intervals);
      outage.current.push(...desktop.current.map((interval) => hostActive ? interval :
        { ...interval, state: "unobserved" as const, attribution: "unobserved" as const }));
    }
  }
  const intervals = outage.intervals.sort((a, b) => a.from - b.from);
  const speeds = partition.observations.filter((row) => row.kind === "speed" && row.observedAt <= now).map((row) => ({
    at: row.observedAt,
    downMbps: typeof row.data.downMbps === "number" ? row.data.downMbps : null,
    upMbps: typeof row.data.upMbps === "number" ? row.data.upMbps : null,
    rating: typeof row.data.rating === "string" ? row.data.rating : null,
    origin: "scheduled" as const,
    source: row.source.kind,
  })).reverse();
  const lastRun = partition.observations.findLast((row) => row.kind === "speed-run");
  const lastStatus = lastRun && lastRun.observedAt >= (speeds[0]?.at ?? -Infinity) && typeof lastRun.data.outcome === "string"
    ? lastRun.data.outcome : speeds.length ? "completed" : null;
  return {
    settings,
    outages: intervals.filter((row) => row.state !== "healthy").reverse(),
    reachabilityCoverage: intervals.filter((row) => row.attribution === "inferred"),
    current: outage.current,
    speeds,
    schedule: {
      nextAt: speedSettings(partition.preferences).nextAt,
      status: partition.preferences.speedPending ? "pending" : lastStatus,
    },
  };
}

function dashboard(partition: MonitoringPartition, now: number, desktopSite: string | undefined) {
  const { observations, preferences } = partition;
  const { reachabilityCoverage, ...events } = history(partition, now, desktopSite);
  const devices = devicesOf(preferences);
  const from = now - WEEK;
  const to = now;
  const intervals = weeklyEvents(events.outages.map((row) => ({ ...row, id: JSON.stringify([row.from, row.state, row.source]) })), from, to);
  const coverage = weeklyEvents(reachabilityCoverage.map((row) => ({ ...row, id: JSON.stringify([row.from, row.state, row.source]) })), from, to)
    .sort((a, b) => a.from - b.from);
  let observedMs = 0;
  let through = from;
  for (const row of coverage) {
    observedMs += Math.max(0, row.to - Math.max(row.from, through));
    through = Math.max(row.to, through);
  }

  const presence = new Map<string, typeof observations>();
  const gaps: MonitoringObservation[] = [];
  for (const row of observations) {
    if (row.kind === "gap") gaps.push(row);
    if (row.kind !== "presence" || typeof row.data.deviceId !== "string") continue;
    const samples = presence.get(row.data.deviceId) ?? [];
    samples.push(row);
    presence.set(row.data.deviceId, samples);
  }
  const alerts = [...presence].flatMap(([id, samples]) =>
    presenceHistory([...gaps, ...samples], id, now).alerts.map((alert) => ({ ...alert, from: alert.at, to: alert.at })),
  );
  return {
    ...events,
    devices,
    weekly: {
      from, to, unobservedMs: to - from - observedMs,
      outageCount: intervals.filter((row) => row.state !== "unobserved").length,
      presenceAlertCount: weeklyEvents(alerts, from, to).length,
      speedTestCount: events.speeds.filter((test) => test.at >= from && test.at < to).length,
      intervals: intervals.map((row) => ({ ...row, durationMs: row.to - row.from })),
      presenceAlerts: weeklyEvents(alerts, from, to),
    },
    allowance: dataAllowance(observations, now, events.settings),
    dailyUsage: dailyUsage(observations, now, events.settings.dailyThresholdBytes),
  };
}

export type MonitoringDashboard = ReturnType<typeof dashboard> & { networkId: string };

async function deviceRef(ctx: CommandContext, device: string, prefs: MonitoringData): Promise<string> {
  return devicesOf(prefs).find((record) => record.id === device)?.id ?? ctx.resolve("device", device);
}

type EvidenceRow = {
  from: number;
  to: number;
  finding: string;
  attribution: string;
  source: string;
  viewpoint?: string | null;
  downMbps?: number | null;
  upMbps?: number | null;
  rating?: string | null;
};

function desktopSite(ctx: CommandContext): string | undefined {
  return ctx.backend.kind === "eero" && !ctx.backend.fake ? ctx.net : undefined;
}

export const commands: AnyCommand[] = [
  defineCommand({
    id: "monitoring.zone.get",
    label: "Network time zone",
    description: "Report the network time zone used for billing boundaries and monitoring quiet hours.",
    icon: "clock",
    params: z.object({}),
    effect: "query",
    topic: "network",
    async run(ctx) {
      return { timezone: (await ctx.backend.network.get(ctx.net)).timezone ?? "UTC" };
    },
  }),
  defineCommand({
    id: "monitoring.get",
    label: "Monitoring history",
    description: "Local monitoring preferences, recent outage and speed evidence, and weekly, billing and daily usage summaries for this network.",
    icon: "activity",
    params: z.object({}),
    effect: "query",
    async run(ctx): Promise<MonitoringDashboard> {
      return { networkId: ctx.net, ...dashboard(await ctx.monitoring.read(ctx.net), ctx.now(), desktopSite(ctx)) };
    },
  }),
  defineCommand({
    id: "monitoring.settings.set",
    label: "Set monitoring preferences",
    description: "Choose local collection, retention, optional gateway speed schedule, billing, a daily usage threshold and quiet hours for this network.",
    icon: "sliders-horizontal",
    params: z.object({
      enabled: z.boolean().optional(),
      retentionDays: boundedInt(1, 365).optional(),
      speedIntervalHours: boundedInt(1, 168).nullable().optional(),
      billingDay: boundedInt(1, 31).optional(),
      allowanceBytes: boundedInt(1, Number.MAX_SAFE_INTEGER).nullable().optional(),
      dailyThresholdBytes: boundedInt(1, Number.MAX_SAFE_INTEGER).nullable().optional(),
      thresholdPercent: boundedInt(1, 100).optional(),
      quietStart: boundedInt(0, 23).nullable().optional(),
      quietEnd: boundedInt(0, 23).nullable().optional(),
    }),
    effect: "write",
    gate: { area: null },
    async run(ctx, changes) {
      let start = false;
      let toggled = false;
      const { preferences } = await ctx.monitoring.update(ctx.net, ({ preferences: prefs, observations }) => {
        const current = prefsOf(prefs);
        const next = { ...current, ...changes };
        if ((next.quietStart === null) !== (next.quietEnd === null)) {
          throw new CommandError("bad_params", "Choose both quiet-hour boundaries or clear both.");
        }
        if (next.enabled !== current.enabled) {
          prefs.enablementRevision = (typeof prefs.enablementRevision === "number" ? prefs.enablementRevision : 0) + 1;
          start = next.enabled;
          toggled = true;
          const binding = desktopSite(ctx) && desktopWanBinding(prefs);
          if (binding && !next.enabled) {
            observations.push(desktopProbeGap(ctx.net, binding.viewpoint, ctx.now(), "Local monitoring paused"));
          }
        }
        if (next.speedIntervalHours !== current.speedIntervalHours) {
          prefs.speedRevision = (typeof prefs.speedRevision === "number" ? prefs.speedRevision : 0) + 1;
          prefs.speedNextAt = next.speedIntervalHours === null ? null : ctx.now() + next.speedIntervalHours * HOUR;
        }
        Object.assign(prefs, changes);
      });
      if (toggled && ctx.host.actions?.wanProbe) ctx.host.actions.wanProbe.changed(ctx.net);
      else if (start) ctx.host.actions?.monitoringChanged?.();
      return prefsOf(preferences);
    },
  }),
  defineCommand({
    id: "monitoring.device.get",
    label: "Device presence history",
    description: "Read this network’s watched-device preferences, local note and observed connection spans.",
    icon: "laptop",
    params: z.object({ device: ref("device") }),
    effect: "query",
    async run(ctx, { device }) {
      const { observations, preferences } = await ctx.monitoring.read(ctx.net);
      const id = await deviceRef(ctx, device, preferences);
      const record = devicesOf(preferences).find((entry) => entry.id === id) ?? { id, note: "", watched: false };
      return { networkId: ctx.net, ...record, ...presenceHistory(observations, id, ctx.now()) };
    },
  }),
  defineCommand({
    id: "monitoring.device.set",
    label: "Set watched device and note",
    description: "Save a note and opt a device in or out of presence monitoring on this network.",
    icon: "laptop",
    params: z.object({
      device: ref("device"),
      watched: z.boolean().optional(),
      note: z.string().trim().max(500).optional(),
    }),
    effect: "write",
    gate: { area: null },
    async run(ctx, { device, watched, note }) {
      const id = await deviceRef(ctx, device, (await ctx.monitoring.read(ctx.net)).preferences);
      const { preferences } = await ctx.monitoring.update(ctx.net, ({ preferences: prefs }) => {
        if (watched !== undefined) {
          const existing = new Set(watchedDeviceIds(prefs));
          if (existing.has(id) !== watched) {
            if (watched) existing.add(id);
            else existing.delete(id);
            prefs.watchedDevices = [...existing];
            prefs.watchedRevision = (typeof prefs.watchedRevision === "number" ? prefs.watchedRevision : 0) + 1;
          }
        }
        if (note !== undefined) {
          const notes = new Map(devicesOf(prefs).filter((entry) => entry.note).map((entry) => [entry.id, entry.note]));
          if (note) notes.set(id, note);
          else notes.delete(id);
          prefs.deviceNotes = Object.fromEntries(notes);
        }
      });
      return { networkId: ctx.net, ...(devicesOf(preferences).find((entry) => entry.id === id) ?? { id, note: "", watched: false }) };
    },
  }),
  defineCommand({
    id: "monitoring.history.clear",
    label: "Clear local monitoring history",
    description: historyClearMessage,
    icon: "trash-2",
    params: z.object({}),
    effect: "destructive",
    gate: { area: null },
    confirmMessage: () => historyClearMessage,
    async run(ctx) {
      await ctx.monitoring.clearHistory(ctx.net);
      return { networkId: ctx.net, cleared: true };
    },
  }),
  defineCommand({
    id: "monitoring.export",
    label: "Export outage and speed evidence",
    description: "Return a redacted CSV of local observation intervals and scheduled speed results in UTC. Excludes network names, identifiers and notes.",
    icon: "download",
    params: z.object({}),
    effect: "query",
    async run(ctx) {
      const events = history(await ctx.monitoring.read(ctx.net), ctx.now(), desktopSite(ctx));
      const desktopProbes = desktopProbeLabels([...events.outages, ...events.current]);
      const fixtures = new Map<string, string>();
      function exportViewpoint(source: (typeof events.outages)[number]["source"]) {
        if (!source?.viewpoint) return null;
        if (source.kind === "host") return desktopProbes.get(source.viewpoint);
        if (source.viewpoint === "eero-cloud") return "eero cloud";
        const key = JSON.stringify(source);
        const known = fixtures.get(key);
        if (known) return known;
        const label = `Probe ${fixtures.size + 1}`;
        fixtures.set(key, label);
        return label;
      }
      const rows: EvidenceRow[] = [
        ...events.outages.map((row) => ({
          from: row.from, to: row.to, finding: row.state, attribution: row.attribution, source: row.source?.kind ?? "local",
          viewpoint: exportViewpoint(row.source),
        })),
        ...events.speeds.map((row) => ({
          from: row.at, to: row.at, finding: "speed-test", attribution: "scheduled", source: row.source,
          downMbps: row.downMbps, upMbps: row.upMbps, rating: row.rating,
        })),
      ];
      rows.sort((a, b) => a.from - b.from);
      return toCsv(rows, [
        { header: "From (UTC)", value: (row) => new Date(row.from).toISOString() },
        { header: "To (UTC)", value: (row) => new Date(row.to).toISOString() },
        { header: "Duration (seconds)", value: (row) => (row.to - row.from) / 1_000 },
        { header: "Finding", value: (row) => row.finding },
        { header: "Attribution", value: (row) => row.attribution },
        { header: "Source", value: (row) => row.source },
        { header: "Download (Mbps)", value: (row) => row.downMbps },
        { header: "Upload (Mbps)", value: (row) => row.upMbps },
        { header: "Plan rating", value: (row) => row.rating },
        { header: "Redacted", value: () => true },
        { header: "Viewpoint", value: (row) => row.viewpoint },
      ]);
    },
  }),
];

import { z } from "zod";
import { dayStart, tzOffset } from "../demo/backend";
import { withBoundEeroSession } from "../eero/client";
import { BackendError, CommandError } from "../errors";
import type { ExtendedUsage, ReportedUsagePoint } from "../model";
import { defineCommand, ref } from "../spec";

const DIRECTIONS = ["down", "up"] as const;
const PARALLEL_WINDOWS = 3;
const OVERLAP_DAYS = 2;

function completedDays(now: number, timezone: string, count: number): number[] {
  let at = dayStart(now, timezone);
  return Array.from({ length: count }, () => {
    at = dayStart(at - 1, timezone);
    return at;
  }).reverse();
}

type Window = { first: number; end: number };

function historyWindows(count: number, profile: boolean): Window[] {
  const size = profile ? 7 : 29;
  const windows: Window[] = [];
  for (let end = count; ; ) {
    const first = Math.max(0, end - size);
    windows.push({ first, end });
    if (first === 0) return windows;
    end = first + OVERLAP_DAYS;
  }
}

function mergeHistory(days: number[], timezone: string, points: ReportedUsagePoint[]): ExtendedUsage["days"] {
  const byStart = new Map(days.map((day) => [day, { down: new Set<number>(), up: new Set<number>() }]));
  for (const point of points) {
    const day = byStart.get(Date.parse(point.at));
    if (!day) continue;
    for (const key of DIRECTIONS) if (point[key] !== null) day[key].add(point[key]);
  }
  const unique = (values: Set<number>) => values.size === 1 ? (values.values().next().value ?? null) : null;
  return Array.from(byStart, ([day, values]) => ({
    date: new Date(day + tzOffset(day, timezone)).toISOString().slice(0, 10),
    down: unique(values.down),
    up: unique(values.up),
  }));
}

const extendedUsage = defineCommand({
  id: "usage.extended",
  label: "Extended data usage",
  description: "Read the last 30 or 90 complete days of eero Plus WAN usage for the network or one profile, including missing daily readings.",
  icon: "chart-area",
  params: z.object({
    days: z.union([z.literal(30), z.literal(90)]).default(30),
    profile: ref("profile").optional().describe("One profile by id or exact name. Omit for the entire network."),
  }),
  effect: "query",
  topic: "usage",
  ttl: 300,
  run: (ctx, p): Promise<ExtendedUsage> => withBoundEeroSession(async () => {
    const backend = ctx.backend;
    const readWindow = backend.usage.extendedWindow;
    const status = await backend.network.capabilities(ctx.net, "historicalUsage");
    const decision = status.features.historicalUsage.read;
    if (decision.state !== "available" || !readWindow) {
      throw new CommandError("access_denied", `Extended data usage is unavailable (${decision.reason}).`);
    }
    if (p.profile && backend.kind === "eero") {
      const { can, role } = await backend.network.permissions(ctx.net);
      const profiles = [can.profiles, can.profile].filter(Boolean);
      if (can.network?.read !== true || profiles.some((area) => area?.read !== true) ||
          (role !== "owner" && !profiles.some((area) => area?.read === true))) {
        throw new CommandError("access_denied", "Reading usage for this profile requires additional permissions.");
      }
    }

    const [network, profileId] = await Promise.all([
      backend.network.get(ctx.net),
      p.profile ? ctx.resolve("profile", p.profile) : null,
    ]);
    const timezone = network.timezone;
    try {
      if (!timezone) throw new Error("Missing network time zone");
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      throw new CommandError("eero_error", "The network’s time zone is unavailable. Daily usage cannot be aligned.");
    }
    const now = ctx.now();
    const days = completedDays(now, timezone, p.days);
    const windows = historyWindows(p.days, profileId !== null);
    const observations: ReportedUsagePoint[] = [];
    const failures: BackendError[] = [];
    const read = ({ first, end }: Window) => readWindow(ctx.net, {
      scope: profileId === null ? "network" : "profile",
      id: profileId,
      range: "month",
      cadence: "daily",
      timezone,
      from: new Date(days[first]!).toISOString(),
      to: new Date(end === p.days ? now : days[end]!).toISOString(),
    });
    for (let index = 0; index < windows.length; index += PARALLEL_WINDOWS) {
      const completed = await Promise.all(windows.slice(index, index + PARALLEL_WINDOWS).map(async (window) => {
        try {
          const points = await read(window);
          return points.filter((point) => {
            const at = Date.parse(point.at);
            return at >= days[window.first]! && at <= days[window.end - 1]!;
          });
        } catch (err) {
          if (!(err instanceof BackendError) || (err.code !== "network_error" && (err.detail?.status ?? 0) < 500)) throw err;
          failures.push(err);
          return [];
        }
      }));
      for (const points of completed) observations.push(...points);
    }
    if (failures.length === windows.length) throw failures[0];
    return {
      networkId: ctx.net,
      profileId,
      timezone,
      source: status.evidenceSource,
      days: mergeHistory(days, timezone, observations),
      failedWindows: failures.length,
    };
  }),
});

export const commands = [extendedUsage];

import { z } from "zod";
import { withBoundEeroSession } from "../eero/client";
import { BackendError, CommandError } from "../errors";
import type { RadioHistory, RadioHistoryFeed } from "../plus";
import { defineCommand } from "../spec";

const MINUTE = 60_000;

type SampleGroup = {
  feed: RadioHistoryFeed;
  channels: Set<number>;
  samples: Map<number, number>;
};

function summarize(feeds: RadioHistoryFeed[], start: number, end: number, step: number): RadioHistory["radios"] {
  const groups = new Map<string, SampleGroup>();
  for (const feed of feeds) {
    const valid = feed.samples.filter(({ at }) => at >= start && at < end);
    if (!valid.length) continue;
    const key = JSON.stringify([feed.eeroId, feed.band, feed.radio]);
    let group = groups.get(key);
    if (!group) {
      group = { feed, channels: new Set(), samples: new Map() };
      groups.set(key, group);
    }
    if (feed.channel !== null) group.channels.add(feed.channel);
    // Keep the greater reading when overlapping provider rows describe
    // the same timestamp (for example around a channel change).
    for (const { at, busy } of valid) group.samples.set(at, Math.max(busy, group.samples.get(at) ?? 0));
  }
  return Array.from(groups.values(), ({ feed, channels, samples }) => {
    const slots = Array.from({ length: (end - start) / step }, () => ({ sum: 0, count: 0 }));
    let sum = 0;
    let peakBusy = 0;
    for (const [at, busy] of samples) {
      const slot = slots[Math.floor((at - start) / step)]!;
      slot.sum += busy;
      slot.count++;
      sum += busy;
      peakBusy = Math.max(peakBusy, busy);
    }
    return {
      eeroId: feed.eeroId, location: feed.location, band: feed.band, radio: feed.radio,
      channels: [...channels].sort((a, b) => a - b),
      averageBusy: sum / samples.size,
      peakBusy,
      busy: slots.map((slot) => slot.count ? slot.sum / slot.count : null),
    };
  }).sort((a, b) => (a.location ?? "").localeCompare(b.location ?? "") ||
    a.eeroId.localeCompare(b.eeroId) || Number(a.band) - Number(b.band) || (a.radio ?? "").localeCompare(b.radio ?? ""));
}

export const radioHistory = defineCommand({
  id: "plus.radio.history",
  label: "Historical Wi-Fi radio analytics",
  description: "Read eero Plus channel busyness for the last 6 or 24 hours, with separate readings per eero and radio band.",
  icon: "radio",
  params: z.object({ hours: z.union([z.literal(6), z.literal(24)]).default(6) }),
  effect: "query",
  topic: "network",
  ttl: 120,
  run: (ctx, { hours }): Promise<RadioHistory> => withBoundEeroSession(async () => {
    const network = ctx.backend.network;
    const status = await network.capabilities(ctx.net, "radioAnalytics");
    const decision = status.features.radioAnalytics.read;
    if (!network.radioHistory || decision.state !== "available") {
      throw new CommandError("access_denied", `Radio history is unavailable (${decision.reason}).`);
    }
    const intervalMinutes = hours === 6 ? 5 : 15;
    const step = intervalMinutes * MINUTE;
    const end = ctx.now();
    const start = end - hours * 60 * MINUTE;
    const from = new Date(start).toISOString();
    const to = new Date(end).toISOString();
    const [scope, feeds] = await Promise.all([network.get(ctx.net), network.radioHistory(ctx.net, from, to)]).catch((err: unknown) => {
      if (err instanceof BackendError && err.detail?.status === 403) {
        throw new CommandError("access_denied", "eero denied access to radio history on this network.");
      }
      throw err;
    });
    return {
      networkId: ctx.net, source: status.evidenceSource, timezone: scope.timezone, hours, from, to, intervalMinutes,
      radios: summarize(feeds, start, end, step),
    };
  }),
});

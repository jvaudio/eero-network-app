import { z } from "zod";
import { NODE_FIRMWARE_FEED, NODE_STATUS_FEED } from "../monitoring/source";
import type { MonitoringObservation, MonitoringSource } from "../monitoring/types";
import type { WanTimelineEvent } from "./timeline";

const nonemptyText = z.string().trim().min(1);
const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const feeds = [
  { feed: NODE_STATUS_FEED, kind: "node", label: "Node status",
    value: z.enum(["online", "degraded", "offline", "updating"]) },
  { feed: NODE_FIRMWARE_FEED, kind: "firmware", label: "Node firmware", value: nonemptyText },
] as const;

type Window = { networkId: string; from: number; to: number };

/** Compare consecutive covered snapshots from one provider viewpoint inside an authorized site partition. */
export function nodeTimelineEvents(rows: MonitoringObservation[], window: Window, source: MonitoringSource): WanTimelineEvent[] {
  const { networkId, from, to } = window;
  const sameSource = (row: MonitoringObservation) => row.source.kind === source.kind && row.source.viewpoint === source.viewpoint;
  const inScope = rows.filter((row) =>
    (row.data.networkId === undefined || row.data.networkId === networkId) &&
    timestamp(row.observedAt) && timestamp(row.collectedAt) && row.collectedAt <= to);
  const events: WanTimelineEvent[] = [];

  for (const { feed, kind, label, value } of feeds) {
    const inventory = z.object({
      scope: z.literal("inventory"),
      nodes: z.array(z.object({ id: nonemptyText, value: value.nullable() })),
    }).refine(({ nodes }) => new Set(nodes.map(({ id }) => id)).size === nodes.length);
    const gaps = inScope.flatMap((row) => {
      const { from, to, feed: gapFeed, deviceId } = row.data;
      if (row.kind !== "gap" || deviceId != null || !timestamp(from) || !timestamp(to) || from >= to) return [];
      const lifecycle = row.source.kind === "local" && row.source.viewpoint === undefined;
      return (lifecycle && gapFeed == null) || ((lifecycle || (row.source.kind === source.kind &&
        (row.source.viewpoint === undefined || row.source.viewpoint === source.viewpoint))) && gapFeed === feed) ? [{ from, to }] : [];
    });
    const snapshots = inScope.filter((row) => row.kind === feed && row.data.networkId === networkId &&
      sameSource(row) && row.observedAt < to).sort((left, right) => left.observedAt - right.observedAt);
    let previous: { at: number; expiresAt: number; values: Map<string, string | null> } | undefined;
    for (const [index, row] of snapshots.entries()) {
      const at = row.observedAt;
      const expiresAt = row.freshness.state === "current" || row.freshness.state === "stale" ? row.freshness.expiresAt : undefined;
      const data = inventory.safeParse(row.data);
      // The store deduplicates observation IDs. Multiple snapshots at one timestamp are ambiguous.
      if (!data.success || snapshots[index - 1]?.observedAt === at || snapshots[index + 1]?.observedAt === at ||
          !timestamp(expiresAt) || expiresAt <= at || gaps.some((gap) => gap.from <= at && at < gap.to)) {
        previous = undefined;
        continue;
      }
      const beforeAt = previous?.at;
      if (at >= from && previous && beforeAt !== undefined && previous.expiresAt >= at &&
          !gaps.some((gap) => gap.from <= at && gap.to > beforeAt)) {
        for (const { id, value } of data.data.nodes) {
          const before = previous.values.get(id);
          if (before == null || value == null || before === value) continue;
          events.push({
            networkId, observedAt: at, previousObservedAt: beforeAt,
            kind, source: source.kind === "eero-cloud" ? "monitor" : "synthetic", deviceIds: [id],
            summary: `${label} changed between inventory observations`,
          });
        }
      }
      previous = { at, expiresAt, values: new Map(data.data.nodes.map(({ id, value }) => [id, value])) };
    }
  }
  return events.sort((left, right) => left.observedAt - right.observedAt);
}

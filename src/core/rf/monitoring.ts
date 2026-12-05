import { z } from "zod";
import { POLL } from "../poll";
import { inferRoamingHistory, type RoamingObservation, type RoamingProvenance, type RoamingRecord } from "./roaming";

/** The association feed written by MON-01's shared device inventory read. */
const associationFeed = "device-association";
const sourceSchema = z.enum(["demo", "fake", "eero-cloud"]);
type ProviderSource = z.infer<typeof sourceSchema>;
const sourceLabels: Record<ProviderSource, RoamingProvenance> = {
  demo: "demo",
  fake: "fake",
  "eero-cloud": "provider-snapshot",
};
const maxIntervalMs = 2 * POLL.network * 1000;

const envelope = z.object({
  id: z.string(),
  kind: z.string(),
  observedAt: z.number(),
  collectedAt: z.number(),
  source: z.object({ kind: z.string() }),
  freshness: z.object({ state: z.enum(["current", "stale", "unavailable", "historical"]) }),
  data: z.unknown(),
});
const reading = z.discriminatedUnion("inventory", [
  z.object({
    inventory: z.literal("observed"), connected: z.boolean(), eeroId: z.string().nullable(),
    band: z.enum(["2.4", "5", "6", "wired"]).nullable(), rssiDbm: z.number().nullable(),
    rxMbps: z.number().nonnegative().nullable(), txMbps: z.number().nonnegative().nullable(),
  }),
  z.object({ inventory: z.literal("absent") }),
]);
const associationData = z.object({
  scope: z.literal("watched"),
  devices: z.array(z.object({ deviceId: z.string() }).passthrough()),
});
const gapData = z.object({
  feed: z.string().optional(), deviceId: z.string().optional(),
  from: z.number(), to: z.number(), reason: z.string(),
});

/** Optional partition reader while the monitoring and RF commits integrate independently. */
type PartitionReader = { monitoring: { read(networkId: string): Promise<{ observations: readonly unknown[] }> } };

export function hasAssociationStore(ctx: object): ctx is PartitionReader {
  if (!("monitoring" in ctx)) return false;
  const store = ctx.monitoring;
  return typeof store === "object" && store !== null && "read" in store && typeof store.read === "function";
}

export function readAssociationHistory(
  rows: readonly unknown[],
  { networkId, deviceId, source, now }: { networkId: string; deviceId: string; source: ProviderSource; now: number },
) {
  const provenance = sourceLabels[source];
  const coverage = new Map<number, RoamingObservation[]>();
  const gaps: RoamingRecord[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const record = envelope.safeParse(row);
    if (!record.success) continue;
    const entry = record.data;
    if (entry.observedAt > now || entry.collectedAt > now || seen.has(entry.id)) continue;
    if (entry.source.kind !== source && !(entry.kind === "gap" && entry.source.kind === "local")) continue;
    seen.add(entry.id);
    if (entry.kind === "gap") {
      const value = gapData.safeParse(entry.data);
      if (value.success && (!value.data.feed || value.data.feed === associationFeed)
          && (!value.data.deviceId || value.data.deviceId === deviceId)) {
        gaps.push({
          kind: "gap", networkId, deviceId, provenance: entry.source.kind === "local" ? "collector" : provenance,
          fromMs: value.data.from, toMs: Math.min(value.data.to, now), reason: value.data.reason,
        });
      }
      continue;
    }
    if (entry.kind !== associationFeed || entry.freshness.state === "unavailable") continue;
    const data = associationData.safeParse(entry.data);
    if (!data.success) continue;
    const slot = coverage.get(entry.observedAt) ?? [];
    coverage.set(entry.observedAt, slot);
    const device = data.data.devices.find((candidate) => candidate.deviceId === deviceId);
    if (!device) continue;
    const parsed = reading.safeParse(device);
    const current = parsed.success && parsed.data.inventory === "observed" ? parsed.data : null;
    const connected = current?.connected === true && entry.freshness.state !== "stale";
    slot.push({
      kind: "observation", networkId, deviceId, provenance, atMs: entry.observedAt,
      status: !current || entry.freshness.state === "stale" ? "missing" : connected ? "connected" : "offline",
      apId: connected ? current.eeroId : null,
      band: connected ? current.band : null,
      signalDbm: connected ? current.rssiDbm : null,
      rxMbps: connected ? current.rxMbps : null,
      txMbps: connected ? current.txMbps : null,
    });
  }

  const relevant = [...coverage].filter(([, views]) => views.length > 0);
  if (!relevant.length) return null;
  const first = relevant.reduce((earliest, [at]) => Math.min(earliest, at), Infinity);
  const records: RoamingRecord[] = gaps.filter((gap) => gap.kind === "gap" && gap.toMs > first);
  for (const [atMs, views] of coverage) {
    if (atMs < first) continue;
    if (views.length) records.push(...views);
    else records.push({
      kind: "observation", networkId, deviceId, provenance, atMs,
      status: "missing", apId: null, band: null, signalDbm: null, rxMbps: null, txMbps: null,
    });
  }
  return inferRoamingHistory(records, { networkId, deviceId, maxIntervalMs });
}

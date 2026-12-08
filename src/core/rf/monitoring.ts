import { z } from "zod";
import { DEVICE_ASSOCIATION_FEED, type MonitoringObservation, type MonitoringSource } from "../monitoring/types";
import { POLL } from "../poll";
import { projectAssociationHistory, type RoamingObservation, type RoamingProvenance, type RoamingRecord } from "./roaming";

type ProviderSource = Extract<MonitoringSource["kind"], "demo" | "fake" | "eero-cloud">;
const sourceLabels: Record<ProviderSource, RoamingProvenance> = {
  demo: "demo",
  fake: "fake",
  "eero-cloud": "provider-snapshot",
};
const maxIntervalMs = 2 * POLL.network * 1000;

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

export function readAssociationData(
  rows: readonly MonitoringObservation[],
  { networkId, deviceId, source, now }: { networkId: string; deviceId: string; source: ProviderSource; now: number },
) {
  const provenance = sourceLabels[source];
  const coverage = new Map<number, RoamingObservation[]>();
  const gaps: RoamingRecord[] = [];
  const seen = new Set<string>();
  for (const entry of rows) {
    if (entry.observedAt > now || entry.collectedAt > now || seen.has(entry.id)) continue;
    if (entry.data.networkId !== undefined && entry.data.networkId !== networkId) continue;
    const inventory = entry.source.kind === source && entry.source.viewpoint === "eero-cloud";
    const inventoryGap = entry.source.kind === source && entry.source.viewpoint === undefined;
    const lifecycle = entry.source.kind === "local" && entry.source.viewpoint === undefined;
    if (!inventory && !(entry.kind === "gap" && (lifecycle || inventoryGap))) continue;
    seen.add(entry.id);
    if (entry.kind === "gap") {
      const value = gapData.safeParse(entry.data);
      if (value.success && (value.data.feed === DEVICE_ASSOCIATION_FEED || (lifecycle && !value.data.feed))
          && (!value.data.deviceId || value.data.deviceId === deviceId)) {
        gaps.push({
          kind: "gap", networkId, deviceId, provenance: entry.source.kind === "local" ? "collector" : provenance,
          fromMs: value.data.from, toMs: Math.min(value.data.to, now), reason: value.data.reason,
        });
      }
      continue;
    }
    if (entry.kind !== DEVICE_ASSOCIATION_FEED || entry.freshness.state === "unavailable") continue;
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
  return projectAssociationHistory(records, { networkId, deviceId, maxIntervalMs });
}

export function readAssociationHistory(
  rows: readonly MonitoringObservation[], scope: Parameters<typeof readAssociationData>[1],
) {
  return readAssociationData(rows, scope)?.history ?? null;
}

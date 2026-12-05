import type { Engine } from "../engine";
import type { DeviceList, Eero, NetworkHealth, NetworkSummary, UsageSeries } from "../model";
import { usageWindow } from "../commands/usage";
import { dayStart, tzOffset } from "../demo/backend";
import { POLL } from "../poll";
import { usageDirectionsReported } from "../usageEvidence";
import { billingPreferences, dailyUsage } from "./report";
import { DEVICE_ASSOCIATION_FEED, type DeviceAssociation, type DeviceAssociationObservation, type MonitoringObservation, type MonitoringSource, type MonitoringStore } from "./types";

export const MONITORING_INTERVAL_MS = POLL.network * 1_000;
/** Observation coverage can tolerate normal cache sharing and minor timer drift. */
const COVERAGE_MS = MONITORING_INTERVAL_MS * 2;
export const NODE_STATUS_FEED = "node-status";
export const NODE_FIRMWARE_FEED = "node-firmware";
const FIRMWARE_RECHECK_MS = 10 * 60 * 1_000;

const USAGE_RECHECK_MS = 60 * 60 * 1_000;

function usagePoints(result: UsageSeries, sampledAt: number, timezone: string, demo: boolean) {
  const { from } = usageWindow(result.range, "daily", sampledAt, timezone);
  const today = dayStart(sampledAt, timezone);
  return result.points.map((point) => {
    const { at, down, up } = point;
    const timestamp = Date.parse(at);
    const reported = demo || usageDirectionsReported(point);
    return { at: timestamp, down, up, sampledAt, reported, complete: reported && timestamp >= from && timestamp < today };
  }).filter(({ at, down, up }) => Number.isFinite(at) && Number.isSafeInteger(down) && Number.isSafeInteger(up) && down >= 0 && up >= 0);
}

type Signal = "up" | "down" | "unknown";
export type ReachabilitySample = {
  networkId: string;
  viewpoint: string;
  observedAt: number;
  gateway: Signal;
  wan: Signal;
  cloud: Signal;
};

export function watchedDeviceIds(preferences: Awaited<ReturnType<MonitoringStore["read"]>>["preferences"]): string[] {
  return Array.isArray(preferences.watchedDevices)
    ? preferences.watchedDevices.filter((id): id is string => typeof id === "string")
    : [];
}

/** A probe adapter must verify that its vantage point belongs to the named network. */
export type MonitoringProbe = (networkId: string, now: number) => Promise<ReachabilitySample | null>;

export function createMonitoringSource({ engine, store, probe, now = Date.now }: {
  engine: Engine;
  store: MonitoringStore;
  probe?: MonitoringProbe;
  now?: () => number;
}) {
  const kind = engine.backend.kind === "demo" ? "demo" : engine.backend.fake ? "fake" : "eero-cloud";
  const provider: MonitoringSource = { kind, viewpoint: "eero-cloud" };

  async function query<T>(command: string, params?: { networkId: string } & Record<string, unknown>) {
    let fetchedAt = now();
    const outcome = await engine.execute<T>(command, params, { onObserved: (at) => { fetchedAt = at; } });
    return { outcome, fetchedAt };
  }

  return {
    async listNetworks(): Promise<string[]> {
      const enabled = await store.enabledNetworkIds?.();
      if (enabled?.length === 0) return [];
      const result = await engine.execute<NetworkSummary[]>("network.list");
      if (!result.ok) throw new Error(result.error.code);
      const optedIn = enabled && new Set(enabled);
      return result.result.map((network) => network.id).filter((id) => !optedIn || optedIn.has(id));
    },
    async collect(networkId: string, collectedAt: number): Promise<MonitoringObservation[]> {
      const observations: MonitoringObservation[] = [];
      function freshness(observedAt: number, coverageMs = COVERAGE_MS): MonitoringObservation["freshness"] {
        const expiresAt = observedAt + coverageMs;
        return { state: now() < expiresAt ? "current" : "stale", expiresAt };
      }
      function add(kind: string, id: string, observedAt: number, source: MonitoringSource, data: MonitoringObservation["data"], coverageMs = COVERAGE_MS) {
        observations.push({
          id,
          kind,
          observedAt,
          collectedAt,
          source,
          freshness: freshness(observedAt, coverageMs),
          data,
        });
      }
      function gap(feed: string, source: MonitoringSource, reason: string, duration = MONITORING_INTERVAL_MS, deviceId?: string, from = collectedAt) {
        observations.push({
          id: `gap:${feed}:${from}${deviceId ? `:${deviceId}` : ""}`,
          kind: "gap",
          observedAt: collectedAt,
          collectedAt,
          source,
          freshness: { state: "unavailable", reason },
          data: { feed, from, to: from + duration, reason: "source-unavailable", ...(deviceId ? { deviceId } : {}) },
        });
      }

      const partition = await store.read(networkId);
      const watched = new Set(watchedDeviceIds(partition.preferences));
      if (watched.size > 0) {
        const { outcome, fetchedAt } = await query<DeviceList>("device.list", { networkId });
        if (outcome.ok) {
          const byId = new Map(outcome.result.devices.map((device) => [device.id, device]));
          const devices: DeviceAssociation[] = [];
          for (const deviceId of watched) {
            const device = byId.get(deviceId);
            if (!device) {
              devices.push({ deviceId, inventory: "absent", connected: null, eeroId: null, band: null, rssiDbm: null, rxMbps: null, txMbps: null });
              gap("presence", provider, "Device absent from inventory", MONITORING_INTERVAL_MS, deviceId, fetchedAt);
              continue;
            }
            const { connected, eeroId, band } = device;
            add("presence", `presence:${fetchedAt}:${deviceId}`, fetchedAt, provider, { deviceId, connected, eeroId });
            // Last-known attachment on a disconnected device is historical. Current link measurements require a connection.
            devices.push({ deviceId, inventory: "observed", connected, eeroId: connected ? eeroId : null, band: connected ? band : null,
              rssiDbm: connected ? device.signal?.dbm ?? null : null,
              rxMbps: connected ? device.link?.rxMbps ?? null : null,
              txMbps: connected ? device.link?.txMbps ?? null : null });
          }
          const snapshot: DeviceAssociationObservation = {
            kind: DEVICE_ASSOCIATION_FEED,
            id: `${DEVICE_ASSOCIATION_FEED}:${fetchedAt}:${partition.preferences.watchedRevision ?? 0}`,
            observedAt: fetchedAt, collectedAt, source: provider, freshness: freshness(fetchedAt),
            data: { scope: "watched", devices },
          };
          observations.push(snapshot);
        } else {
          gap("presence", provider, outcome.error.code);
          gap(DEVICE_ASSOCIATION_FEED, provider, outcome.error.code);
        }
      }

      const { outcome, fetchedAt } = await query<NetworkHealth>("network.health", { networkId });
      if (outcome.ok) {
        const { status, internet, eeros } = outcome.result;
        add(NODE_STATUS_FEED, `${NODE_STATUS_FEED}:${kind}:${fetchedAt}`, fetchedAt, provider, {
          networkId, scope: "inventory", nodes: eeros.map(({ id, status }) => ({ id, value: status === "unknown" ? null : status })),
        });
        if (internet.ispUp === false || status === "offline" || internet.ispUp === true || status === "online") {
          const state = internet.ispUp === false || status === "offline" ? "active" : "resolved";
          const reason = internet.ispUp === false ? "ISP reported unreachable" : status === "offline" ? "Network reported offline" : null;
          add("provider-outage", `provider-outage:${fetchedAt}`, fetchedAt, provider, { state, reason });
        }
      } else {
        gap("provider-outage", provider, outcome.error.code);
        gap(NODE_STATUS_FEED, provider, outcome.error.code);
      }

      const lastFirmwareAttempt = partition.observations.findLast((row) =>
        row.source.kind === provider.kind && row.source.viewpoint === provider.viewpoint &&
        (row.kind === NODE_FIRMWARE_FEED || (row.kind === "gap" && row.data.feed === NODE_FIRMWARE_FEED)));
      if (!lastFirmwareAttempt || collectedAt - lastFirmwareAttempt.collectedAt >= FIRMWARE_RECHECK_MS) {
        const firmware = await query<Eero[]>("eero.list", { networkId });
        if (firmware.outcome.ok) {
          const nodes = firmware.outcome.result.filter((node) => node.kind === "eero")
            .map(({ id, firmware }) => ({ id, value: firmware?.trim() || null }));
          add(NODE_FIRMWARE_FEED, `${NODE_FIRMWARE_FEED}:${kind}:${firmware.fetchedAt}`, firmware.fetchedAt, provider,
            { networkId, scope: "inventory", nodes }, FIRMWARE_RECHECK_MS + MONITORING_INTERVAL_MS);
        } else {
          gap(NODE_FIRMWARE_FEED, provider, firmware.outcome.error.code, FIRMWARE_RECHECK_MS);
        }
      }

      if (probe) {
        const sample = await probe(networkId, collectedAt).catch(() => null);
        if (sample?.networkId === networkId && sample.viewpoint && Number.isFinite(sample.observedAt) && sample.observedAt <= now()) {
          add("reachability", `reachability:${sample.viewpoint}:${sample.observedAt}`, sample.observedAt, {
            kind: engine.backend.kind === "demo" ? "demo" : engine.backend.fake ? "fake" : "host",
            viewpoint: sample.viewpoint,
          }, { gateway: sample.gateway, wan: sample.wan, cloud: sample.cloud });
        } else {
          gap("reachability", { kind: "local" }, "Probe viewpoint unavailable for this network");
        }
      }

      const lastUsage = partition.observations.findLast((row) => row.kind === "usage" || (row.kind === "gap" && row.data.feed === "usage"));
      if (!lastUsage || collectedAt - lastUsage.collectedAt >= USAGE_RECHECK_MS) {
        await collectUsage();
      }

      async function collectUsage() {
        const capability = await engine.execute<{
          networkId: string;
          features?: { usage?: { read?: { state: string; reason?: string | null } } };
        }>("network.capabilities", { networkId });
        const decision = capability.ok && capability.result.networkId === networkId ? capability.result.features?.usage?.read : null;
        // The standalone synthetic worktree can exercise existing demo and fake usage before EERO-32 is integrated.
        const standaloneFixture = kind !== "eero-cloud" && !capability.ok && capability.error.code === "unknown_command";
        const allowed = decision?.state === "available" || standaloneFixture;
        const billing = billingPreferences(partition.preferences);
        if (!allowed && billing.quietStart === null && billing.dailyThresholdBytes === null) {
          gap("usage", provider, decision?.reason ?? "Usage capability is unavailable", USAGE_RECHECK_MS);
          return;
        }

        const { outcome: net, fetchedAt: networkAt } = await query<{ timezone: string }>("monitoring.zone.get", { networkId });
        const timezone = net.ok ? net.result.timezone ?? "UTC" : "UTC";
        if (net.ok) observations.push({ id: `network-zone:${networkAt}`, kind: "network-zone", observedAt: networkAt, collectedAt,
          source: provider, freshness: { state: "historical" }, data: { timezone } });
        if (!allowed || !net.ok) {
          gap("usage", provider, decision?.reason ?? (!net.ok ? net.error.code : "Usage capability is unavailable"), USAGE_RECHECK_MS);
          return;
        }
        const month = await query<UsageSeries>("usage.get", { networkId, range: "month" });
        if (!month.outcome.ok) {
          gap("usage", provider, month.outcome.error.code, USAGE_RECHECK_MS);
          return;
        }
        const localDay = new Date(collectedAt + tzOffset(collectedAt, timezone)).getUTCDate();
        // Reuse the recent-week feed at rollover if the current month cannot confirm yesterday.
        const rollover = localDay === 1;
        const yesterday = rollover ? dailyUsage(partition.observations, collectedAt, billing.dailyThresholdBytes) : null;
        const needsYesterday = yesterday !== null && (yesterday.state !== "complete" || yesterday.timezone !== timezone);
        const needsRecentWeek = (billing.billingDay > 1 && localDay < 7) || needsYesterday;
        const week = needsRecentWeek ? await query<UsageSeries>("usage.get", { networkId, range: "week" }) : undefined;
        const previousMonth = week?.outcome.ok ? usagePoints(week.outcome.result, week.fetchedAt, timezone, kind === "demo").filter(({ at }) =>
          new Date(at + tzOffset(at, timezone)).getUTCDate() > 7) : [];
        const points = [...previousMonth, ...usagePoints(month.outcome.result, month.fetchedAt, timezone, kind === "demo")];
        const weekAt = week?.outcome.ok ? week.fetchedAt : 0;
        observations.push({ id: `usage:${month.fetchedAt}:${weekAt}`, kind: "usage", observedAt: Math.max(month.fetchedAt, weekAt), collectedAt,
          source: provider, freshness: { state: "historical" }, data: { timezone, points } });
      }

      return observations;
    },
  };
}

/** Fictional probes exercise each outage classification without opening a socket. */
export const demoMonitoringProbe: MonitoringProbe = async (networkId, now) => {
  const phase = Math.floor(now / (5 * MONITORING_INTERVAL_MS)) % 10;
  return {
    networkId,
    viewpoint: "fixture-host",
    observedAt: now,
    gateway: phase === 0 ? "down" : "up",
    wan: phase === 0 ? "unknown" : phase === 2 ? "down" : "up",
    cloud: phase === 0 || phase === 2 ? "unknown" : phase === 4 ? "down" : "up",
  };
};

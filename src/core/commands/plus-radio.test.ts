import { describe, expect, it } from "vitest";
import { createFakeEero, fail, ok } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createDemoBackend } from "../demo";
import { createEeroBackend } from "../eero/backend";
import { createEngine } from "../engine";
import type { ExecuteResult } from "../errors";
import type { PlusNetworkStatus, RadioHistory } from "../plus";

const now = Date.parse("2026-12-05T23:43:20Z");
const scope = { networkId: "100001" };
const since = now - 6 * 3_600_000;
const at = (minute: number) => since + minute * 60_000;

async function result<T>(pending: Promise<ExecuteResult<T>>): Promise<T> {
  const response = await pending;
  if (!response.ok) throw new Error(response.error.message);
  return response.result;
}

function fixture() {
  const grants = { dynamic_dns: true, internet_backup: true, channel_utilization: true };
  const backup = { enabled: true, denied: false };
  const radio = { malformed: false, empty: false };
  const fake = createFakeEero({ routes: [
    { method: "GET", path: "/entitlements/networks/:net/features", handle: () => ok({
      entitlements: [{ state: "active", display_name: "Fixture bundle" }],
      features: Object.fromEntries(Object.entries(grants).map(([name, capable]) => [name, { capability: { capable } }])),
    }) },
    { method: "GET", path: "/networks/:net/backupinternet", handle: () => backup.denied
      ? fail(403, "fixture.denied") : ok({ backup_internet_enabled: backup.enabled, irrelevant: "fixture-secret" }) },
    { method: "GET", path: "/networks/:net/channel_utilization", handle: () => ok(radio.malformed ? {} : {
      eeros: [{ eero_id: 11, location: "Desk" }, { eero_id: 12, location: "Landing" }],
      utilization: radio.empty ? [] : [
        { eero_id: 11, band: "band_5GHz_low", channel: 36, time_series_data: [
          { timestamp: at(0), busy: 0 }, { timestamp: at(1), busy: 10 }, { timestamp: at(11), busy: 40 },
          { timestamp: at(-1), busy: 100 }, { timestamp: now, busy: 100 },
          { timestamp: at(5) / 1000, busy: 20 }, { timestamp: at(6), busy: -1 }, { timestamp: at(9), busy: 101 },
          { timestamp: at(10), busy: null, noise: -100 },
        ] },
        { eero_id: "11", band: "band_5GHz_low", channel: 44, time_series_data: [
          { timestamp: at(1), busy: 20 }, { timestamp: at(12), busy: 60 },
        ] },
        { eero_id: 11, band: "band_5GHz_high", channel: 153, time_series_data: [{ timestamp: at(0), busy: 0 }] },
        { eero_id: 12, band: "band_6GHz", channel: 69, time_series_data: [{ timestamp: at(10), busy: 18 }] },
        { eero_id: 12, band: "unknown", time_series_data: [{ timestamp: at(0), busy: 99 }] },
      ],
    }) },
  ] });
  const site = fake.state.networks.get(scope.networkId)!;
  Object.assign(site.network, {
    premium_status: "active", premium_details: { tier: "provider-bundle" }, ddns: { enabled: false, subdomain: "fixture-secret.example" },
    backup_internet_enabled: true,
    capabilities: { ddns_enabled: { capable: true }, backup_access_point: { capable: true }, channel_settings: { capable: false } },
  });
  site.permissions.permissions = { network: { read: true } };
  const session = fake.signIn();
  const secrets: SecretStore = { load: async () => session, save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
  const backend = createEeroBackend({ secrets, origin: fake.origin, fetch: fake.fetch });
  return { engine: createEngine({ backend, clock: () => now }), fake, site, grants, backup, radio };
}

describe("read-only Plus network settings and radio history", () => {
  it("uses independent live grants and checks backup status without inventory, probes or writes", async () => {
    const { engine, fake, grants, backup } = fixture();
    const fetch = () => result(engine.execute<PlusNetworkStatus>("plus.network.get", scope, { fresh: true }));
    const status = await fetch();
    expect(status.plan).toBe("unknown");
    expect(status.settings).toMatchObject({ ddns: false, backupInternet: true });
    expect(status.features.radioAnalytics.read.state).toBe("available");
    for (const feature of ["ddns", "backupInternet", "radioAnalytics"] as const) {
      expect(status.features[feature].write.state).not.toBe("available");
    }
    expect(JSON.stringify(status)).not.toContain("fixture-secret");
    backup.enabled = false;
    expect((await fetch()).settings).toMatchObject({ ddns: false, backupInternet: null });
    backup.denied = true;
    const denied = await fetch();
    expect(denied.features.backupInternet.read.reason).toBe("access_denied");
    expect(denied.settings.backupInternet).toBeNull();
    grants.dynamic_dns = false;
    expect((await fetch()).features.ddns.read.reason).toBe("entitlement_denied");
    expect(fake.log.every(({ method, path }) => method === "GET" &&
      !/backup_access_points|connectivity_check|channel_utilization/.test(path))).toBe(true);
  });

  it("aggregates bounded radio samples without mixing nodes or bands, filling gaps, or losing real zeroes", async () => {
    const { engine, fake } = fixture();
    const history = await result(engine.execute<RadioHistory>("plus.radio.history", scope));
    expect(history).toMatchObject({ networkId: scope.networkId, source: "provider", hours: 6, intervalMinutes: 5 });
    expect(history.radios).toHaveLength(3);
    const low = history.radios.find((item) => item.radio === "low")!;
    expect(low).toMatchObject({ location: "Desk", band: "5", channels: [36, 44], averageBusy: 30, peakBusy: 60 });
    expect(low.busy).toHaveLength(72);
    expect(low.busy.slice(0, 4)).toEqual([10, null, 50, null]);
    expect(history.radios.find((item) => item.radio === "high")?.busy.slice(0, 2)).toEqual([0, null]);
    const day = await result(engine.execute<RadioHistory>("plus.radio.history", { ...scope, hours: 24 }));
    expect(day.radios[0]?.busy).toHaveLength(96);
    expect(day.intervalMinutes).toBe(15);
    const reads = fake.log.filter(({ path }) => path.endsWith("/channel_utilization"));
    expect(reads.map(({ method }) => method)).toEqual(["GET", "GET"]);
    expect(Object.fromEntries(new URLSearchParams(reads[0]?.query))).toEqual({ start: history.from, end: history.to });
    expect(fake.writes).toHaveLength(0);
    expect(fake.log.some(({ path }) => path.endsWith("/backupinternet"))).toBe(false);
  });

  it("separates empty data from invalid replies and denies absent entitlements and rights", async () => {
    const { engine, fake, grants, site, radio } = fixture();
    const read = () => engine.execute("plus.radio.history", scope, { fresh: true });
    radio.empty = true;
    expect(await result(read())).toMatchObject({ radios: [] });
    radio.malformed = true;
    expect(await read()).toMatchObject({ ok: false, error: { code: "eero_error" } });
    const previous = fake.log.filter(({ path }) => path.endsWith("/channel_utilization")).length;
    grants.channel_utilization = false;
    expect(await read()).toMatchObject({ ok: false, error: { code: "access_denied" } });
    grants.channel_utilization = true;
    site.permissions.permissions!.network!.read = false;
    expect(await read()).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(fake.log.filter(({ path }) => path.endsWith("/channel_utilization"))).toHaveLength(previous);
    expect(fake.writes).toHaveLength(0);
  });

  it("serves synthetic radio history in demo mode", async () => {
    const backend = createDemoBackend({ clock: () => now });
    const engine = createEngine({ backend, clock: () => now });
    const history = await result(engine.execute<RadioHistory>("plus.radio.history", { networkId: "4821907", hours: 24 }));
    expect(history.source).toBe("demo");
    expect(history.radios[0]?.busy.filter((value) => value !== null)).toHaveLength(96);
  });
});

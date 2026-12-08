import { describe, expect, it } from "vitest";
import { createFakeEero, ok as response, fail, type Route } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createDemoBackend } from "../demo";
import { dayStart } from "../demo/backend";
import { createEeroBackend } from "../eero/backend";
import { createEngine } from "../engine";
import type { ExecuteResult } from "../errors";
import type { ExtendedUsage } from "../model";
import type { PlusNetworkStatus } from "../plus";

const now = Date.parse("2026-11-12T22:41:00Z");
const networkId = "100001";
const scope = { networkId };
const zone = "America/New_York";
const day = 86_400_000;

async function result<T>(pending: Promise<ExecuteResult<T>>): Promise<T> {
  const reply = await pending;
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.result;
}

function setup() {
  const policy = { threat: false, ads: true, dnsAds: true, status: 200 };
  const grants = { historical_data_usage: true, ad_blocking: true, advanced_security: undefined as boolean | undefined };
  const settings = { failFirst: false, conflict: false };
  const usageHandler: Route["handle"] = ({ req }) => {
    expect(req.method).toBe("GET");
    expect(req.rawBody).toBe("");
    expect(req.query.get("timezone")).toBe(zone);
    expect(req.query.get("cadence")).toBe("daily");
    const start = Date.parse(req.query.get("start") ?? "");
    const end = Date.parse(req.query.get("end") ?? "");
    const profile = req.route.includes("/profiles/700");
    expect(dayStart(end, zone) - start).toBeLessThan((profile ? 7.1 : 29.1) * day);
    expect(end).toBeLessThanOrEqual(now);
    const date = (value: string) => Date.parse(value);
    const entries: { time: string; value: number }[] = [];
    // Simulate a provider that clips the trailing day on every older window.
    for (let at = dayStart(start, zone); at < dayStart(end, zone) - (end === now ? 0 : day); at = dayStart(at + 26 * 3_600_000, zone)) {
      const value = at === date("2026-11-04T05:00:00Z") ? 0 : 100;
      entries.push({ time: new Date(at).toISOString(), value });
    }
    const missingUp = "2026-11-05T05:00:00.000Z";
    const conflictAt = "2026-11-01T04:00:00.000Z";
    const download = settings.conflict && entries.some(({ time }) => time === conflictAt)
      ? [...entries, { time: conflictAt, value: 101 }] : entries;
    return response({ series: [
      { type: "download", values: download },
      { type: "upload", values: entries.filter(({ time }) => time !== missingUp) },
    ] });
  };
  const routes: Route[] = [
    { method: "GET", path: "/entitlements/networks/:id/features", handle: () => response({
      entitlements: [{ display_name: "Fixture bundle", state: "active" }],
      features: Object.fromEntries(Object.entries(grants).map(([key, capable]) => [key, { capability: { capable } }])),
    }) },
    { method: "GET", path: "/networks/:id/dns_policies/network", handle: () => policy.status === 403
      ? fail(403, "fixture.denied")
      : response({ dns_policies: { block_malware: policy.threat, ad_block: policy.dnsAds }, ad_block_settings: { enabled: policy.ads } }) },
    { method: "GET", path: "/networks/:id/data_usage", handle: usageHandler },
    { method: "GET", path: "/networks/:id/data_usage/profiles/:profile", handle: usageHandler },
  ];
  const fake = createFakeEero({ routes });
  const site = fake.state.networks.get(networkId)!;
  Object.assign(site.network, { premium_status: "active", premium_details: { tier: "fixture-bundle" }, timezone: { value: zone } });
  site.network.capabilities = Object.fromEntries(
    ["historical_usage", "dnsfilter_threat_categories", "ad_block", "ad_block_viewable"].map((flag) => [flag, { capable: true }]),
  );
  site.permissions.role = "network-owner";
  site.permissions.permissions = { network: { read: true } };
  const token = fake.signIn();
  const secrets: SecretStore = { load: async () => token, save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
  let failedStart: string | undefined;
  const fetch: typeof globalThis.fetch = (request, init) => {
    const url = new URL(String(request));
    if (settings.failFirst && url.pathname.endsWith("/data_usage")) {
      failedStart ??= url.searchParams.get("start") ?? "";
      if (url.searchParams.get("start") === failedStart) return Promise.reject(new Error("Simulated unavailable segment"));
    }
    return fake.fetch(request, init);
  };
  const backend = createEeroBackend({ secrets, origin: fake.origin, fetch });
  const engine = createEngine({ backend, clock: () => now });
  return { engine, fake, site, policy, grants, settings };
}

describe("live Plus read-only features", () => {
  it("shows explicit security values on a generic bundle and keeps ad and threat eligibility separate", async () => {
    const { engine, fake, policy, grants } = setup();
    const read = () => result(engine.execute<PlusNetworkStatus>("plus.network.get", scope, { fresh: true }));
    const status = await read();
    expect(status.plan).toBe("unknown");
    expect(status.settings).toMatchObject({ advancedSecurity: false, adBlocking: true });
    expect(status.features.historicalUsage.read.state).toBe("available");
    expect(status.features.advancedSecurity.write.state).toBe("unknown");
    expect(status.features.adBlocking.write.state).toBe("unknown");
    policy.dnsAds = false;
    expect((await read()).settings).toMatchObject({ advancedSecurity: false, adBlocking: null });
    policy.ads = false;
    policy.threat = true;
    expect((await read()).settings).toMatchObject({ advancedSecurity: true, adBlocking: false });
    grants.advanced_security = false;
    const denied = await read();
    expect(denied.settings.advancedSecurity).toBeNull();
    expect(denied.features.advancedSecurity.read.reason).toBe("entitlement_denied");
    expect(denied.settings.adBlocking).toBe(false);
    policy.status = 403;
    const deniedPolicy = await read();
    expect(deniedPolicy.settings.adBlocking).toBeNull();
    expect(deniedPolicy.features.adBlocking.read.reason).toBe("access_denied");
    expect(await engine.execute("plus.security.set", { ...scope, feature: "adBlocking", enabled: true }))
      .toMatchObject({ ok: false, error: { code: "unknown_command" } });
    expect(fake.writes).toHaveLength(0);
  });

  it("uses bounded overlapping profile reads, aligns through DST and preserves per-direction holes and zeroes", async () => {
    const { engine, fake, settings } = setup();
    settings.conflict = true;
    const data = await result(engine.execute<ExtendedUsage>("usage.extended", { ...scope, days: 90, profile: "700" }));
    expect(data).toMatchObject({ networkId, profileId: "700", timezone: zone, source: "provider", failedWindows: 0 });
    expect(data.days).toHaveLength(90);
    expect(new Set(data.days.map(({ date }) => date)).size).toBe(90);
    expect(data.days.at(-1)?.date).toBe("2026-11-11");
    expect(data.days.filter(({ up, down }) => up === null || down === null)).toEqual([
      { date: "2026-11-01", up: 100, down: null },
      { date: "2026-11-05", up: null, down: 100 },
    ]);
    expect(data.days.find(({ date }) => date === "2026-11-04")).toEqual({ date: "2026-11-04", down: 0, up: 0 });
    const queries = fake.log.filter(({ path }) => path.includes("/data_usage"));
    expect(queries).toHaveLength(18);
    expect(queries.every(({ path }) => path.endsWith("/data_usage/profiles/700"))).toBe(true);
    expect(fake.log.some(({ path }) => path.includes("/dns_policies/"))).toBe(false);
    expect(fake.writes).toHaveLength(0);
  });

  it("refuses an unentitled or bridged scope and a profile without permission", async () => {
    const { engine, fake, site, grants } = setup();
    const run = (args: { networkId: string; profile?: string } = scope) => engine.execute("usage.extended", args, { fresh: true });
    grants.historical_data_usage = false;
    expect(await run()).toMatchObject({ ok: false, error: { code: "access_denied" } });
    grants.historical_data_usage = true;
    site.network.connection = { mode: "bridged" };
    expect(await run()).toMatchObject({ ok: false, error: { code: "access_denied" } });
    site.network.connection.mode = "nat";
    site.permissions.permissions!.profiles = { read: false };
    expect(await run({ ...scope, profile: "700" })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(fake.log.some(({ path }) => path.includes("/data_usage"))).toBe(false);
  });

  it("reports a failed window and still returns the older data when another window responds", async () => {
    const { engine, settings } = setup();
    settings.failFirst = true;
    const data = await result(engine.execute<ExtendedUsage>("usage.extended", scope));
    expect(data.failedWindows).toBe(1);
    expect(data.days[0]?.down).toBe(100);
    expect(data.days.at(-1)).toEqual({ date: "2026-11-11", down: null, up: null });
  }, 8_000);

  it("serves a 30-day demo series without provider reads", async () => {
    const backend = createDemoBackend({ clock: () => now });
    const engine = createEngine({ backend, clock: () => now });
    const data = await result(engine.execute<ExtendedUsage>("usage.extended", { networkId: "4821907" }));
    expect(data.days).toHaveLength(30);
    expect(data.days.some(({ down }) => down !== null && down > 0)).toBe(true);
    expect(data.source).toBe("demo");
  });
});

import { describe, expect, it, vi } from "vitest";
import { createFakeEero, ok as response, type Route } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createDemoBackend } from "../demo";
import { createEeroBackend } from "../eero/backend";
import { RateLimiter } from "../eero/ratelimit";
import { createEngine } from "../engine";
import { BackendError, type ExecuteResult } from "../errors";
import type { PlusNetworkStatus, PlusProfilePolicy } from "../plus";

const MAPLE = "4821907";
const LAKE = "5130264";
const BRIDGE = "6092118";
const PROFILE = { networkId: MAPLE, profile: "Mia" };
const BLOCK = { ...PROFILE, list: "block" };
const NOW = Date.parse("2026-11-12T22:41:00Z");

async function ok<R>(reply: Promise<ExecuteResult<R>>): Promise<R> {
  const result = await reply;
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.result;
}

function demo() {
  const backend = createDemoBackend({ clock: () => NOW });
  return { backend, engine: createEngine({ backend, clock: () => NOW }) };
}

describe("Plus demo commands", () => {
  it("keeps capability evidence scoped through network changes and defers unknown writes", async () => {
    const { engine } = demo();
    const maple = await ok(engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: MAPLE }));
    expect(maple).toMatchObject({ networkId: MAPLE, plan: "plus", evidenceSource: "demo" });
    expect(maple.features.domainLists.write.state).toBe("available");

    await ok(engine.execute("network.select", { network: BRIDGE }));
    const bridge = await ok(engine.execute<PlusNetworkStatus>("network.capabilities"));
    expect(bridge.features.domainLists.write).toEqual({ state: "unavailable", reason: "bridge_mode" });
    expect(bridge.features.usage.read.state).toBe("unavailable");
    const offline = await ok(engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: LAKE }));
    expect(offline).toMatchObject({ networkId: LAKE, plan: "free" });
    expect(offline.features.adBlocking.write.state).toBe("stale");
    expect(engine.selectedNetworkId()).toBe(BRIDGE);
    expect(await engine.execute("plus.security.set", { feature: "adBlocking", enabled: true })).toMatchObject({
      ok: false, error: { code: "access_denied" },
    });
  });

  it("configures each feature independently and preserves false on read-back", async () => {
    const { engine } = demo();
    await ok(engine.execute("plus.security.set", { networkId: MAPLE, feature: "advancedSecurity", enabled: true }));
    await ok(engine.execute("plus.security.set", { networkId: MAPLE, feature: "adBlocking", enabled: true }));
    const before = await ok(engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: MAPLE }));
    expect(before.settings).toMatchObject({ advancedSecurity: true, adBlocking: true });
    await ok(engine.execute("plus.security.set", { networkId: MAPLE, feature: "advancedSecurity", enabled: false }));
    const after = await ok(engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: MAPLE }));
    expect(after.settings).toMatchObject({ advancedSecurity: false, adBlocking: true });
  });

  it("previews conflicts, applies unique domains, exports, and removes without touching the categories", async () => {
    const { engine } = demo();
    await ok(engine.execute("plus.categories.set", { ...PROFILE, categories: ["adult", "violent"] }));
    const text = "EXAMPLE.test\nexample.test\nhttps://bad.example";
    expect(await ok(engine.execute("plus.profile.preview", { ...BLOCK, text }))).toMatchObject({
      rows: [{ disposition: "add" }, { disposition: "duplicate" }, { disposition: "invalid" }],
    });
    expect(await engine.execute("plus.domains.apply", { ...BLOCK, text })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect(await ok(engine.execute("plus.domains.apply", { ...BLOCK, text: "EXAMPLE.test\nexample.test" }))).toEqual({
      added: ["example.test"], pending: [], notice: null,
    });
    expect(await ok(engine.execute("plus.profile.preview", { ...BLOCK, text: "example.test" }))).toMatchObject({
      rows: [{ disposition: "existing" }], existingText: "example.test",
    });
    expect(await ok(engine.execute("plus.profile.preview", { ...PROFILE, list: "allow", text: "example.test" }))).toMatchObject({
      rows: [{ disposition: "conflict" }],
    });
    await ok(engine.execute("plus.domains.remove", { ...BLOCK, domain: "EXAMPLE.test" }));
    const after = await ok(engine.execute<{ policy: PlusProfilePolicy }>("plus.profile.get", PROFILE));
    expect(after.policy).toEqual({ categories: ["adult", "violent"], allow: [], block: [] });
    expect(await engine.execute("plus.categories.set", { ...PROFILE, categories: ["unknown-category"] })).toMatchObject({
      ok: false, error: { code: "bad_params" },
    });
  });

  it("returns an exact verified prefix and resumes without duplicating a change whose response was lost", async () => {
    const { backend } = demo();
    const insert = backend.profile.setDemoPlusDomain!;
    let interrupt = true;
    const engine = createEngine({
      backend: {
        ...backend,
        profile: {
          ...backend.profile,
          async setDemoPlusDomain(...args) {
            await insert(...args);
            if (interrupt && args[3] === "beta.example") {
              interrupt = false;
              throw new BackendError("network_error", "Simulated interruption.");
            }
          },
        },
      },
    });
    const first = await ok(engine.execute("plus.domains.apply", { ...BLOCK, text: "alpha.example\nbeta.example\ngamma.example" }));
    expect(first).toEqual({ added: ["alpha.example"], pending: ["beta.example", "gamma.example"], notice: "Simulated interruption." });
    const next = await ok(engine.execute("plus.domains.apply", { ...BLOCK, text: "beta.example\ngamma.example" }));
    expect(next).toEqual({ added: ["gamma.example"], pending: [], notice: null });
    const after = await ok(engine.execute<{ policy: PlusProfilePolicy }>("plus.profile.get", PROFILE));
    expect(after.policy.block).toEqual(["alpha.example", "beta.example", "gamma.example"]);
  });

  it("bounds each bulk run and leaves the continuation to the caller", async () => {
    const { engine } = demo();
    const domains = Array.from({ length: 51 }, (_, i) => `site-${i}.example`);
    const reply = await ok(engine.execute("plus.domains.apply", { ...BLOCK, text: domains.join("\n") }));
    expect(reply).toEqual({
      added: domains.slice(0, 50), pending: domains.slice(50), notice: "Review the remaining domains before continuing.",
    });
  });

  it("exports a scoped list and resumes selected removals after an uncertain result", async () => {
    const { backend } = demo();
    const change = backend.profile.setDemoPlusDomain!;
    let interrupt = true;
    const engine = createEngine({ backend: { ...backend, profile: { ...backend.profile, async setDemoPlusDomain(...args) {
      await change(...args);
      if (interrupt && !args[4] && args[3] === "beta.example") {
        interrupt = false;
        throw new BackendError("network_error", "Simulated interruption.");
      }
    } } } });
    const categories = ["social", "gaming", "safe_search", "youtube_restricted"];
    await ok(engine.execute("plus.categories.set", { ...PROFILE, categories }));
    const text = "alpha.example\nbeta.example\ngamma.example\nkeep.example";
    await ok(engine.execute("plus.domains.apply", { ...BLOCK, text }));
    const allow = { ...PROFILE, list: "allow" };
    await ok(engine.execute("plus.domains.apply", { ...allow, text: "permit.example" }));
    expect(await ok(engine.execute("plus.domains.export", BLOCK))).toMatchObject({ networkId: MAPLE, list: "block", text });
    expect(await engine.execute("plus.domains.remove_batch", { ...BLOCK, domains: ["alpha.example", "beta.example\n"] })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    const first = await ok(engine.execute("plus.domains.remove_batch", { ...BLOCK, domains: ["ALPHA.example.", "beta.example", "gamma.example"] }));
    expect(first).toEqual({ changed: ["alpha.example"], pending: ["beta.example", "gamma.example"], notice: "Simulated interruption." });
    const resumed = await ok(engine.execute("plus.domains.remove_batch", { ...BLOCK, domains: ["beta.example", "gamma.example", "gamma.example"] }));
    expect(resumed).toEqual({ changed: ["gamma.example"], pending: [], notice: null });
    expect(await ok(engine.execute("plus.profile.get", PROFILE))).toMatchObject({ policy: { categories, block: ["keep.example"], allow: ["permit.example"] } });
    expect(await ok(engine.execute("plus.domains.export", { ...BLOCK, profile: "Alex" }))).toMatchObject({ text: "" });
  });
});

describe("fake eero capability query", () => {
  it("returns only authorized embedded state and keeps network-wide Plus writes unavailable", async () => {
    const fake = createFakeEero({ now: () => NOW });
    const network = fake.state.networks.get("100001")!.network;
    Object.assign(network, {
      premium_status: "trialing",
      premium_details: { tier: "plus", key: "fixture-billing-secret" },
      ddns: { enabled: false, subdomain: "hidden-host.example" },
      backup_internet_enabled: true,
      capabilities: { device_usage: { capable: true }, ddns_enabled: { capable: true }, backup_access_point: { capable: true } },
    });
    const secrets: SecretStore = { load: async () => fake.signIn(), save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
    let upstreamAvailable = true;
    const fetch: typeof globalThis.fetch = (request, init) => {
      if (!upstreamAvailable) return Promise.reject(new Error("Simulated offline provider"));
      return fake.fetch(request, init);
    };
    const backend = createEeroBackend({ secrets, origin: fake.origin, fetch });
    const engine = createEngine({ backend, clock: () => NOW });
    const result = await ok(engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: "100001" }));
    expect(result).toMatchObject({
      plan: "plus", evidenceSource: "provider", settings: { ddns: false, backupInternet: true, advancedSecurity: null, adBlocking: null },
    });
    expect(JSON.stringify(result)).not.toMatch(/fixture-billing-secret|hidden-host|password/);
    expect(Object.values(result.features).every((feature) => feature.write.state !== "available")).toBe(true);
    expect(engine.commands().some((command) => command.id === "plus.categories.set" && command.effect === "write")).toBe(true);
    expect(await engine.execute("plus.categories.set", { networkId: "100001", profile: "unused", categories: [] })).toMatchObject({
      ok: false, error: { code: "access_denied" },
    });
    expect(await engine.execute("plus.security.set", { feature: "adBlocking", enabled: true })).toMatchObject({
      ok: false, error: { code: "unknown_command" },
    });
    expect(await engine.execute("plus.domains.export", { networkId: "100001", profile: "unused", list: "block" })).toMatchObject({
      ok: false, error: { code: "access_denied" },
    });
    expect(fake.log.every((request) => request.method === "GET")).toBe(true);
    expect(fake.log.every((request) => !request.path.includes("backup_access_points"))).toBe(true);

    Object.assign(network, { premium_status: "inactive" });
    const free = await ok(engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: "100001" }, { fresh: true }));
    expect(free.features.usage.read.state).toBe("available");
    expect(free.features.ddns.read.reason).toBe("plus_required");
    expect(free.features.backupInternet.read.reason).toBe("entitlement_unknown");
    expect(free.settings).toMatchObject({ ddns: null, backupInternet: null });


    upstreamAvailable = false;
    vi.useFakeTimers();
    try {
      const pending = engine.execute<PlusNetworkStatus>("network.capabilities", { networkId: "100001" }, { fresh: true });
      await vi.advanceTimersByTimeAsync(5_100);
      const offline = await ok(pending);
      expect(offline.features.ddns.read).toEqual({ state: "unavailable", reason: "cloud_unavailable" });
      expect(offline.settings.ddns).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

function liveFixture() {
  const net = "100001";
  const profileId = "700";
  const ref = `/2.2/networks/${net}/profiles/${profileId}`;
  const fields = ["block_pornographic_content", "block_illegal_content", "block_violent_content", "block_shopping_content",
    "block_social_content", "block_messaging_content", "block_streaming_content", "block_gaming_content", "safe_search_enabled", "youtube_restricted"];
  const flags: Record<string, boolean> = Object.fromEntries(fields.map((key) => [key, false]));
  type Entry = { domain_name: string; applied_to_network: boolean; profile_list: { profile_url: string }[] };
  const allowed: Entry[] = [];
  const blocked: Entry[] = [];
  let entitlement = true;
  let unknownPolicy = false;
  const routes: Route[] = [
    { method: "GET", path: "/entitlements/networks/:id/features", handle: () => response({
      entitlements: [{ display_name: "Provider bundle", state: "active" }], features: {
        content_filter: { capability: { capable: entitlement } }, block_and_allow_sites: { capability: { capable: entitlement } },
      },
    }) },
    { method: "GET", path: "/networks/:id/dns_policies/advanced_content_filter", handle: () => response({ allowed_list: allowed, blocked_list: blocked }) },
    { method: "GET", path: "/networks/:id/dns_policies/profiles/:profile", handle: ({ params }) => response({
      unified_content_filters: { dns_policies: unknownPolicy ? { block_social_content: false } : flags },
      advanced_content_filters: {
        allowed_list: allowed.filter((row) => row.profile_list.some((item) => item.profile_url.endsWith(`/${params.profile}`))).map((row) => row.domain_name),
        blocked_list: blocked.filter((row) => row.profile_list.some((item) => item.profile_url.endsWith(`/${params.profile}`))).map((row) => row.domain_name),
      },
    }) },
    { method: "POST", path: "/networks/:id/dns_policies/profiles/:profile", handle: ({ req, params }) => {
      expect(params).toMatchObject({ id: net, profile: profileId });
      expect(req.encoding).toBe("json");
      expect(Object.keys(req.body)).toHaveLength(1);
      for (const [key, value] of Object.entries(req.body)) if (fields.includes(key) && typeof value === "boolean") flags[key] = value;
      return response();
    } },
    { method: "PUT", path: "/networks/:id/dns_policies/profiles/:list", handle: ({ req, params }) => {
      expect(req.body.profiles).toEqual([ref]);
      const list = params.list === "allowed" ? allowed : blocked;
      const domain = String(req.body.domain);
      if (req.body.is_delete === true) list.splice(list.findIndex((row) => row.domain_name === domain), 1);
      else list.push({ domain_name: domain, applied_to_network: false, profile_list: [{ profile_url: ref }] });
      return response();
    } },
  ];
  const fake = createFakeEero({ now: () => NOW, routes });
  const site = fake.state.networks.get(net)!;
  Object.assign(site.network, { premium_status: "active", premium_details: { tier: "fixture-bundle" } });
  site.network.capabilities = Object.fromEntries(["unified_content_filters", "allow_block_edit", "dnsfilter_allowlist", "dnsfilter_blocklist"]
    .map((key) => [key, { capable: true }]));
  site.permissions.role = "network-owner";
  site.permissions.permissions = { network: { read: true, update: true } };
  const token = fake.signIn();
  const secrets: SecretStore = { load: async () => token, save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
  const engine = createEngine({ backend: createEeroBackend({ secrets, origin: fake.origin, fetch: fake.fetch,
    limiter: new RateLimiter({ perWindow: 300 }) }), clock: () => NOW });
  return { fake, engine, site, ref, flags, allowed, blocked, scope: { networkId: net, profile: profileId },
    disableEntitlement: () => { entitlement = false; }, hideFilterFields: () => { unknownPolicy = true; } };
}

describe("verified provider profile controls", () => {
  it("writes filters independently and verifies profile-scoped additions and removals", async () => {
    const { engine, scope, fake, flags } = liveFixture();
    expect(await ok(engine.execute("plus.profile.get", scope))).toMatchObject({
      capabilities: { contentFilters: { write: { state: "available" } }, domainLists: { write: { state: "available" } } },
      policy: { categories: [], allow: [], block: [] },
    });
    await ok(engine.execute("plus.categories.set", { ...scope, expected: [], categories: ["social", "safe_search"] }));
    expect(flags).toMatchObject({ block_social_content: true, safe_search_enabled: true, block_gaming_content: false });
    expect(await engine.execute("plus.categories.set", { ...scope, expected: [], categories: ["violent"] })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    for (const [list, domain] of [["allow", "allow.example"], ["block", "block.example"]]) {
      expect(await ok(engine.execute("plus.domains.apply", { ...scope, list, text: domain }))).toMatchObject({ added: [domain], pending: [] });
      expect(await ok(engine.execute("plus.domains.export", { ...scope, list }))).toMatchObject({ text: domain });
      expect(await ok(engine.execute("plus.domains.remove_batch", { ...scope, list, domains: [domain] }))).toMatchObject({ changed: [domain], pending: [] });
    }
    await ok(engine.execute("plus.categories.set", { ...scope, expected: ["social", "safe_search"], categories: [] }));
    expect(await ok(engine.execute("plus.profile.get", scope, { fresh: true }))).toMatchObject({ policy: { categories: [], allow: [], block: [] } });
    expect(fake.writes).toHaveLength(8);
    expect(fake.writes.every((entry) => /\/dns_policies\/profiles\/(700|allowed|blocked)$/.test(entry.path))).toBe(true);
  });

  it("fails closed for global or shared entries, changed permissions, and missing policy or entitlement", async () => {
    const { engine, scope, fake, site, ref, allowed, blocked, disableEntitlement, hideFilterFields } = liveFixture();
    allowed.push({ domain_name: "global.example", applied_to_network: true, profile_list: [] });
    blocked.push({ domain_name: "shared.example", applied_to_network: false, profile_list: [{ profile_url: ref }, { profile_url: ref.replace(/700$/, "701") }] });
    expect(await ok(engine.execute("plus.domains.apply", { ...scope, list: "allow", text: "global.example" }))).toMatchObject({ added: [], pending: ["global.example"] });
    expect(await ok(engine.execute("plus.domains.remove_batch", { ...scope, list: "block", domains: ["shared.example"] }))).toMatchObject({ changed: [], pending: ["shared.example"] });
    hideFilterFields();
    expect(await ok(engine.execute("plus.profile.get", scope))).toMatchObject({ capabilities: { contentFilters: { write: { state: "unknown" } }, domainLists: { write: { state: "available" } } } });
    expect(await engine.execute("plus.categories.set", { ...scope, categories: ["violent"] })).toMatchObject({ ok: false });
    site.permissions.role = "standard-admin";
    site.permissions.permissions!.profiles = { read: true, update: true };
    expect(await ok(engine.execute("plus.profile.get", scope, { fresh: true }))).toMatchObject({ capabilities: { domainLists: { read: { state: "available" }, write: { state: "unavailable" } } } });
    expect(await engine.execute("plus.domains.apply", { ...scope, list: "allow", text: "new.example" })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    site.permissions.role = "network-owner";
    disableEntitlement();
    expect(await engine.execute("plus.domains.apply", { ...scope, list: "allow", text: "new.example" })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(fake.writes).toHaveLength(0);
  });
});

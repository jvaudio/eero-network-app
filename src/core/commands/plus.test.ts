import { describe, expect, it, vi } from "vitest";
import { createFakeEero } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createDemoBackend } from "../demo";
import { createEeroBackend } from "../eero/backend";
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
});

describe("fake eero capability query", () => {
  it("returns only authorized embedded state and registers no Plus writes", async () => {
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
    expect(engine.commands().some((command) => command.id.startsWith("plus.") && command.effect !== "query")).toBe(false);
    expect(await engine.execute("plus.security.set", { feature: "adBlocking", enabled: true })).toMatchObject({
      ok: false, error: { code: "unknown_command" },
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

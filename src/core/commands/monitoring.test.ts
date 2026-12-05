import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createFakeEero } from "../../../test/fake-eero/server";
import { composeBackend, type SecretStore } from "../backend";
import { createDemoBackend } from "../demo";
import { createEeroBackend } from "../eero/backend";
import { createEngine } from "../engine";
import type { DeviceList, NetworkSummary } from "../model";
import { claimMonitoringAlert } from "../monitoring/alerts";
import { createMonitoringCollector } from "../monitoring/collector";
import { billingPreferences, billingWindow, dailyUsage, dataAllowance, inQuietHours, weeklyEvents } from "../monitoring/report";
import { createMonitoringSource, demoMonitoringProbe, MONITORING_INTERVAL_MS } from "../monitoring/source";
import { fileMonitoringStore, memoryMonitoringStore } from "../monitoring/store";
import { DEVICE_ASSOCIATION_FEED, type DeviceAssociationObservation, type MonitoringData, type MonitoringObservation } from "../monitoring/types";
import { allCommands } from "../registry";
import { defineCommand } from "../spec";
import { DESKTOP_WAN_BINDING_PREFERENCE } from "../wan/desktopBinding";
import { encodeWanMonitoringObservation, WAN_PROBE_VIEWPOINT_PREFERENCE, WAN_QUALITY_FEED } from "../wan/monitoring";
import { assessWanQuality, type WanTargetObservation } from "../wan/quality";
import type { MonitoringDashboard } from "./monitoring";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PERIOD = MONITORING_INTERVAL_MS;
const NOW = Date.parse("2026-11-20T12:00:00Z");
const DAY = 86_400_000;
const net = "4821907";
const prefs = { networkId: net };
function row(kind: string, id: string, at: number, data: MonitoringData, viewpoint = "synthetic-private-origin"): MonitoringObservation {
  return { kind, id, observedAt: at, collectedAt: at, data, source: { kind: "demo", viewpoint },
    freshness: { state: "current", expiresAt: at + 3 * PERIOD } };
}

describe("monitoring command surfaces and collection", () => {
  it("stays dormant until enabled and reuses the observed timestamps of cached interactive queries", async () => {
    let time = NOW;
    const backend = createDemoBackend({ clock: () => time });
    const timeNow = () => time;
    const engine = createEngine({ backend, clock: timeNow });
    const store = engine.monitoring;
    const listNetworks = vi.spyOn(backend.network, "list");
    const health = vi.spyOn(backend.network, "health");
    const inventory = vi.spyOn(backend.device, "list");
    const source = createMonitoringSource({ engine, store, now: timeNow, probe: demoMonitoringProbe });
    expect(await source.listNetworks()).toEqual([]);
    expect(listNetworks).not.toHaveBeenCalled();
    const listed = await engine.execute<DeviceList>("device.list", prefs);
    expect(listed.ok).toBe(true);
    if (!listed.ok || !listed.result.devices[0]) throw new Error("Missing demo device");
    const device = listed.result.devices[0].id;
    expect(await engine.execute("monitoring.device.set", { ...prefs, device, watched: true, note: "Fictional sensor" })).toMatchObject({ ok: true });
    await store.update(net, ({ preferences }) => { preferences.watchedDevices = [device, "missing-fixture"]; });
    expect(await engine.execute("monitoring.settings.set", { ...prefs, enabled: true, retentionDays: 7 })).toMatchObject({ ok: true });
    expect(await source.listNetworks()).toEqual([net]);
    expect((await engine.execute("network.health", prefs)).ok).toBe(true);
    const inventoryReads = inventory.mock.calls.length;
    time += 1_000;
    const collector = createMonitoringCollector({ ...source, store, clock: { now: timeNow, setTimeout, clearTimeout } });
    await collector.runOnce();
    expect(health).toHaveBeenCalledTimes(1);
    const observations = (await store.read(net)).observations;
    expect(observations.find((result) => result.kind === "presence")).toMatchObject({ observedAt: NOW, collectedAt: time, data: { deviceId: device } });
    expect(observations.some((result) => result.kind === "reachability" && result.source.kind === "demo")).toBe(true);
    const assoc = observations.find((result) => result.kind === DEVICE_ASSOCIATION_FEED) as DeviceAssociationObservation;
    expect(assoc).toMatchObject({ observedAt: NOW, collectedAt: time, source: { kind: "demo" }, data: { scope: "watched", devices: [
      { deviceId: device, inventory: "observed", connected: expect.any(Boolean) },
      { deviceId: "missing-fixture", inventory: "absent", connected: null, eeroId: null, band: null, rssiDbm: null, rxMbps: null, txMbps: null },
    ] } });
    expect(observations.find((result) => result.kind === "gap" && result.data.deviceId === "missing-fixture"))
      .toMatchObject({ data: { feed: "presence", from: NOW } });
    expect(observations.some((result) => result.kind === "presence" && result.data.deviceId === "missing-fixture")).toBe(false);
    expect(inventory).toHaveBeenCalledTimes(inventoryReads);
    expect((await engine.execute<MonitoringDashboard>("monitoring.get", prefs))).toMatchObject({
      ok: true, result: { networkId: net, settings: { enabled: true, retentionDays: 7 }, devices: expect.arrayContaining([{ id: device, note: "Fictional sensor", watched: true }]) },
    });
  });

  it("fails closed on an unavailable usage entitlement and a probe bound to another network", async () => {
    const backend = createDemoBackend({ clock: () => NOW });
    const capability = defineCommand({
      id: "network.capabilities", label: "Fixture capabilities", params: z.object({}), effect: "query",
      async run(ctx) {
        return { networkId: ctx.net, features: { usage: { read: { state: "unknown", reason: "role_unknown" } } } };
      },
    });
    const usage = vi.spyOn(backend.usage, "series");
    const engine = createEngine({ backend, clock: () => NOW, commands: [...allCommands().filter((cmd) => cmd.id !== capability.id), capability] });
    const source = createMonitoringSource({ engine, store: engine.monitoring, now: () => NOW, probe: async (_id, observedAt) => ({
      networkId: "another-network", observedAt, viewpoint: "synthetic-wrong-site", gateway: "down", wan: "down", cloud: "down",
    }) });
    const observations = await source.collect(net, NOW);
    expect(usage).not.toHaveBeenCalled();
    expect(observations.find((result) => result.kind === "gap" && result.data.feed === "usage"))
      .toMatchObject({ freshness: { state: "unavailable", reason: "role_unknown" } });
    expect(observations.some((result) => result.kind === "reachability")).toBe(false);
    expect(dataAllowance(observations, NOW, billingPreferences({}))).toMatchObject({ usedBytes: null, reason: "role_unknown" });
  });

  it("evaluates an optional daily threshold from the existing network-scoped collector feed", async () => {
    const backend = createDemoBackend({ clock: () => NOW });
    const original = backend.usage.series;
    const usage = vi.spyOn(backend.usage, "series").mockImplementation(async (id, query) => ({
      ...(await original(id, query)),
      points: [{ at: "2026-11-19T08:00:00Z", down: 120, up: 80 }, { at: "2026-11-20T08:00:00Z", down: 400, up: 0 }],
    }));
    const engine = createEngine({ backend, clock: () => NOW });
    const store = engine.monitoring;
    const source = createMonitoringSource({ engine, store, now: () => NOW });
    const set = (value: number | null, networkId = net) =>
      engine.execute("monitoring.settings.set", { networkId, enabled: true, dailyThresholdBytes: value });

    expect(await set(0)).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect(await set(200)).toMatchObject({ ok: true, result: { dailyThresholdBytes: 200 } });
    await set(10, "5130264");
    const observations = await source.collect(net, NOW);
    await store.update(net, (draft) => { draft.observations.push(...observations); });
    expect(usage.mock.calls.map(([id, q]) => [id, q.scope, q.id, q.range])).toEqual([[net, "network", null, "month"]]);
    expect(observations.find((row) => row.kind === "usage")).toMatchObject({ data: { points: [
      { at: Date.parse("2026-11-19T08:00:00Z"), sampledAt: NOW, complete: true },
      { at: Date.parse("2026-11-20T08:00:00Z"), sampledAt: NOW, complete: false },
    ] } });
    const read = (networkId = net) => engine.execute<MonitoringDashboard>("monitoring.get", { networkId });
    expect(await read()).toMatchObject({ ok: true, result: { dailyUsage: {
      state: "complete", from: Date.parse("2026-11-19T08:00:00Z"), to: Date.parse("2026-11-20T08:00:00Z"),
      timezone: "America/Los_Angeles", usedBytes: 200, thresholdBytes: 200, thresholdReached: true,
      asOf: NOW, source: { kind: "demo" },
    } } });
    expect(await read("5130264")).toMatchObject({ ok: true, result: { dailyUsage: {
      state: "unavailable", usedBytes: null, thresholdBytes: 10, thresholdReached: null, timezone: null,
    } } });
    const bridged = await source.collect("6092118", NOW);
    expect(dailyUsage(bridged, NOW, 10)).toMatchObject({
      state: "unavailable", timezone: null, reason: "bridge_mode", thresholdReached: null,
    });
    await set(10, "6092118");
    const configuredBridge = await source.collect("6092118", NOW);
    expect(dailyUsage(configuredBridge, NOW, 10)).toMatchObject({
      state: "unavailable", timezone: "America/Los_Angeles", reason: "bridge_mode", thresholdReached: null,
    });
    await set(null);
    expect(await read()).toMatchObject({ ok: true, result: { dailyUsage: {
      state: "complete", usedBytes: 200, thresholdBytes: null, thresholdReached: null,
    } } });
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps usage JSON compatible and requires both raw directions (%s) for a threshold", async (withUpload) => {
    const fake = createFakeEero({ now: () => NOW });
    const networkId = "100001";
    Object.assign(fake.state.networks.get(networkId)!.network, { capabilities: { device_usage: { capable: true } } });
    const token = fake.signIn();
    const secrets: SecretStore = {
      load: async () => token, save: async () => "memory", clear: async () => {}, storage: async () => "memory",
    };
    const day = "2026-11-19T05:00:00.000Z";
    const fetch: typeof globalThis.fetch = async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request);
      if (url.pathname !== `/2.2/networks/${networkId}/data_usage`) return fake.fetch(request, init);
      const values = [{ time: day, value: 0 }];
      const series = [
        { type: "download", values },
        ...(withUpload ? [{ type: "upload", values }] : []),
      ];
      return Response.json({ meta: { code: 200 }, data: { series } });
    };
    const backend = createEeroBackend({ secrets, origin: fake.origin, fetch });
    const engine = createEngine({ backend, clock: () => NOW });
    const oldContract = await engine.execute("usage.get", { networkId, range: "month" });
    expect(oldContract).toMatchObject({ ok: true, result: { todaySoFar: null } });
    if (!oldContract.ok) throw new Error(oldContract.error.message);
    expect((oldContract.result as { points: unknown[] }).points).toEqual([{ at: day, down: 0, up: 0 }]);

    const source = createMonitoringSource({ engine, store: engine.monitoring, now: () => NOW });
    const rows = await source.collect(networkId, NOW);
    expect(dailyUsage(rows, NOW, 1)).toMatchObject({
      state: withUpload ? "complete" : "partial",
      usedBytes: withUpload ? 0 : null,
      thresholdReached: withUpload ? false : null,
      reason: withUpload ? null : "The sample did not report both usage directions.",
      source: { kind: "fake" },
    });
    expect(dataAllowance(rows, NOW, billingPreferences({ billingDay: 19 }))).toMatchObject({
      state: withUpload ? "partial" : "unavailable", usedBytes: withUpload ? 0 : null, projectedBytes: withUpload ? 0 : null,
    });
  });

  it("uses one shared recent-week refill at rollover and skips it once yesterday is verified", async () => {
    let time = Date.parse("2026-12-01T18:00:00Z");
    const backend = createDemoBackend({ clock: () => time });
    const original = backend.usage.series;
    const usage = vi.spyOn(backend.usage, "series").mockImplementation(async (id, query) => ({
      ...(await original(id, query)),
      points: [
        ...(query.range === "week" ? [{ at: "2026-11-30T08:00:00Z", down: 10, up: 1 }] : []),
        { at: "2026-12-01T08:00:00Z", down: 2, up: 1 },
      ],
    }));
    const engine = createEngine({ backend, clock: () => time });
    const source = createMonitoringSource({ engine, store: engine.monitoring, now: () => time });
    const first = await source.collect(net, time);
    await engine.monitoring.update(net, ({ observations }) => { observations.push(...first); });
    expect(dailyUsage(first, time, 12)).toMatchObject({ state: "complete", usedBytes: 11, thresholdReached: false });
    time += 60 * PERIOD;
    await source.collect(net, time);
    expect(usage.mock.calls.map(([, q]) => [q.scope, q.range])).toEqual([
      ["network", "month"], ["network", "week"], ["network", "month"],
    ]);
  });

  it("persists notes across restart, exports redacted evidence, and clears only the chosen network with confirmation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eero-mon-"));
    const backend = createDemoBackend({ clock: () => NOW });
    const engineFor = () => createEngine({ backend, clock: () => NOW, monitoring: fileMonitoringStore(dir, { now: () => NOW }) });
    try {
      const first = engineFor();
      const networks = await first.execute<NetworkSummary[]>("network.list");
      const other = networks.ok ? networks.result.find((network) => network.id !== net)?.id : undefined;
      const listed = await first.execute<DeviceList>("device.list", prefs);
      const device = listed.ok && listed.result.devices[0]?.id;
      if (!device || !other) throw new Error("Missing demo fixture");
      expect(await first.execute("monitoring.device.set", { ...prefs, device, watched: true, note: "Private synthetic note" })).toMatchObject({ ok: true });
      const reachability = row("reachability", "fixture-inferred", NOW - PERIOD, { gateway: "up", cloud: "unknown", wan: "down" });
      const speed = row("speed", "fixture-speed", NOW - PERIOD, { downMbps: 80, upMbps: 20, rating: "poor" });
      await first.monitoring.update(net, (draft) => draft.observations.push(reachability, speed));
      await first.monitoring.update(other, (draft) => draft.observations.push({ ...speed, id: "other-network-speed" }));
      const second = engineFor();
      const check = await second.execute<string>("monitoring.export", prefs);
      const csv = check.ok ? check.result : "";
      expect(csv).toContain("wan,inferred,demo");
      expect(csv).toContain("speed-test,scheduled,demo,80,20,poor,true");
      expect(csv).toContain("Probe 1");
      for (const value of [device, net, reachability.source.viewpoint, "Private synthetic note"]) expect(csv).not.toContain(value);
      expect(await second.execute("monitoring.history.clear", prefs)).toMatchObject({ ok: false, error: { code: "needs_confirm" } });
      expect(await second.execute("monitoring.history.clear", { ...prefs, confirm: true })).toMatchObject({ ok: true });
      expect(await second.execute("monitoring.device.get", { ...prefs, device })).toMatchObject({
        ok: true, result: { networkId: net, note: "Private synthetic note", watched: true, spans: [] },
      });
      expect((await second.monitoring.read(other)).observations).toHaveLength(1);
      expect((await second.monitoring.read(net)).observations).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shows bound desktop gateway, WAN, and cloud failures with time, gaps, stale coverage and redacted export", async () => {
    let now = NOW;
    const backend = composeBackend("eero", createDemoBackend({ clock: () => now }));
    const engine = createEngine({ backend, clock: () => now });
    const source = { kind: "host", viewpoint: "desktop:00000000-0000-0000-0000-000000000001" } as const;
    const targets = ["gateway", "external", "external", "dns", "eero-cloud"] as const;
    const reading = (observedAt: number, failure: string, cloudDnsUnavailable = false) =>
      encodeWanMonitoringObservation(assessWanQuality({
        networkId: net, origin: "desktop-local", observedAt,
        targets: targets.map((target, index): WanTargetObservation => {
          const unavailable = target === "eero-cloud" && cloudDnsUnavailable;
          const up = target !== failure && !unavailable;
          return { target, targetId: String(index), attempted: unavailable ? 0 : 3, received: up ? 3 : 0,
            latencyMs: up ? 1 : null, jitterMs: up ? 0 : null,
            ...(unavailable ? { limitation: "cloud-dns-unavailable" } : {}) };
        }),
      }), source, observedAt + 5);

    const start = now - 6 * PERIOD;
    const unknownCloud = start + 4 * PERIOD;
    const gapAt = start + 3 * PERIOD;
    const gap = { ...row("gap", "binding-gap", gapAt, {
      networkId: net, feed: WAN_QUALITY_FEED, from: gapAt, to: gapAt + 1, lostBinding: true,
    }), source };
    await engine.monitoring.update(net, ({ preferences, observations }) => {
      preferences.enabled = true;
      preferences[WAN_PROBE_VIEWPOINT_PREFERENCE] = source.viewpoint;
      preferences[DESKTOP_WAN_BINDING_PREFERENCE] = { version: 1, viewpoint: source.viewpoint, lanFingerprint: "a".repeat(64) };
      observations.push(reading(start, "gateway"), reading(start + PERIOD, "external"), reading(start + 2 * PERIOD, "eero-cloud"),
        gap, reading(unknownCloud, "dns", true), {
          ...reading(unknownCloud - 5, "gateway"), id: "other-binding", source: { ...source, viewpoint: "foreign-viewpoint" },
        }, {
          ...reading(unknownCloud - 5, "gateway"), id: "other-site", data: { ...reading(unknownCloud - 5, "gateway").data, networkId: "other" },
        });
    });
    const dashboard = await engine.execute<MonitoringDashboard>("monitoring.get", prefs);
    if (!dashboard.ok) throw new Error(dashboard.error.message);
    expect(dashboard.result.outages.filter(({ state }) => state !== "unobserved").toReversed()).toEqual(
      ["gateway", "wan", "cloud"].map((state, index) => ({
        state, from: start + index * PERIOD, to: start + (index + 1) * PERIOD, durationMs: PERIOD,
        source, attribution: "inferred", reason: null,
      })),
    );
    expect(dashboard.result.outages).toContainEqual(expect.objectContaining({ state: "unobserved", from: gapAt, to: unknownCloud, source }));
    expect(dashboard.result.current).toContainEqual(expect.objectContaining({
      state: "unobserved", from: unknownCloud + 1.5 * PERIOD, to: now, reason: "stale", source,
    }));
    const exportResult = await engine.execute<string>("monitoring.export", prefs);
    if (!exportResult.ok) throw new Error(exportResult.error.message);
    for (const state of ["gateway", "wan", "cloud"]) expect(exportResult.result).toContain(`${state},inferred,host`);
    expect(exportResult.result).toContain("Probe 1");
    expect(exportResult.result).not.toContain(source.viewpoint);

    expect(await engine.execute("monitoring.settings.set", { ...prefs, enabled: false })).toMatchObject({ ok: true });
    const disabledAt = now;
    now += 1;
    const disabled = await engine.execute<MonitoringDashboard>("monitoring.get", prefs);
    expect((await engine.monitoring.read(net)).observations).toContainEqual(expect.objectContaining({
      kind: "gap", source, data: expect.objectContaining({ feed: WAN_QUALITY_FEED, from: disabledAt }),
    }));
    expect(disabled).toMatchObject({ ok: true, result: { current: expect.arrayContaining([expect.objectContaining({ state: "unobserved", source })]),
      outages: expect.arrayContaining([expect.objectContaining({ state: "cloud" })]) } });
  });

  it("leases collection to one app process and releases on explicit quit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eero-mon-lease-"));
    let now = NOW;
    const clock = { now: () => now, setTimeout, clearTimeout };
    const first = fileMonitoringStore(dir, { now: clock.now });
    const second = fileMonitoringStore(dir, { now: clock.now });
    const collect = vi.fn(async () => []);
    const options = { clock, intervalMs: PERIOD, lease: true, collect, listNetworks: async () => [net] };
    const a = createMonitoringCollector({ ...options, store: first });
    const b = createMonitoringCollector({ ...options, store: second });
    try {
      await first.update(net, ({ preferences }) => { preferences.enabled = true; });
      await Promise.all([a.runOnce(), b.runOnce()]);
      expect(collect).toHaveBeenCalledTimes(1);
      await a.stop();
      now += PERIOD;
      await b.runOnce();
      expect(collect).toHaveBeenCalledTimes(2);
    } finally {
      await a.stop();
      await b.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("claims a debounced presence and slow-test notice once and respects quiet hours", async () => {
    const store = memoryMonitoringStore({ now: () => NOW });
    const items = [
      row("presence", "a", NOW - 4 * PERIOD, { deviceId: "fictional", connected: true }),
      row("presence", "b", NOW - 2 * PERIOD, { deviceId: "fictional", connected: false }),
      row("presence", "c", NOW - PERIOD, { deviceId: "fictional", connected: false }),
      row("speed", "test", NOW - PERIOD, { rating: "poor" }),
    ];
    const init = async (id: string, settings: MonitoringData) => store.update(id, (draft) => {
      draft.preferences = { enabled: true, watchedDevices: ["fictional"], ...settings };
      draft.observations = items;
    });
    await init(net, {});
    const notices = await Promise.all([
      claimMonitoringAlert(store, net, NOW, 3 * PERIOD),
      claimMonitoringAlert(store, net, NOW, 3 * PERIOD),
    ]);
    expect(notices.filter(Boolean)).toEqual([{ title: "Network monitoring", body: expect.stringContaining("below your plan") }]);
    expect(notices[0]?.body).toContain("watched device changed");
    await init("quiet", { quietStart: 11, quietEnd: 13 });
    expect(await claimMonitoringAlert(store, "quiet", NOW, 3 * PERIOD)).toBeUndefined();
    expect(await claimMonitoringAlert(store, "quiet", NOW + PERIOD, 3 * PERIOD)).toBeUndefined();
  });
});

describe("billing and weekly summaries", () => {
  it("uses local billing boundaries over daylight saving and clamps February’s billing day", () => {
    expect(billingWindow(Date.parse("2026-03-09T12:00Z"), "America/Chicago", 8)).toEqual({
      from: Date.parse("2026-03-08T06:00Z"), to: Date.parse("2026-04-08T05:00Z"),
    });
    expect(billingWindow(Date.parse("2026-02-28T23:00Z"), "America/Chicago", 31)).toEqual({
      from: Date.parse("2026-02-28T06:00Z"), to: Date.parse("2026-03-31T05:00Z"),
    });
    expect(inQuietHours(Date.parse("2026-02-28T06:00Z"), "America/Chicago", billingPreferences({ quietStart: 22, quietEnd: 7 }))).toBe(true);
  });

  it("distinguishes measured zero, incomplete billing coverage and no usage", () => {
    const from = Date.parse("2026-11-01T00:00Z");
    const at = from + DAY + 1_000_000;
    const usage = row("usage", "zero", at, { timezone: "UTC", points: [{ at: from, down: 0, up: 0 }, { at: from + DAY, down: 0, up: 0 }] });
    const configured = billingPreferences({ allowanceBytes: 1_000 });
    expect(dataAllowance([usage], at, configured)).toMatchObject({ state: "measured", usedBytes: 0, projectedBytes: 0 });
    expect(dataAllowance([usage], at + 2 * DAY, configured)).toMatchObject({ state: "partial", usedBytes: 0, projectedBytes: null });
    expect(dataAllowance([], at, configured)).toMatchObject({ state: "unavailable", usedBytes: null, projectedBytes: null });
  });

  it.each([
    ["2026-03-09T12:00Z", "2026-03-08T06:00Z", "2026-03-09T05:00Z"],
    ["2026-11-02T12:00Z", "2026-11-01T05:00Z", "2026-11-02T06:00Z"],
  ])("only evaluates a verified completed day across DST at %s", (now, start, end) => {
    const time = Date.parse(now);
    const from = Date.parse(start);
    const to = Date.parse(end);
    const timezone = "America/Chicago";
    const legacy = row("usage", "legacy", time - 1000, { timezone, points: [{ at: from, down: 2000, up: 0 }] });
    const early = row("usage", "early", time, { timezone, points: [{ at: from, down: 1000, up: 0, sampledAt: to - 1, reported: true, complete: true }] });
    const zero = row("usage", "zero", time, { timezone, points: [{ at: from, down: 0, up: 0, sampledAt: to, reported: true, complete: true }] });
    expect(dailyUsage([early], time, 500)).toMatchObject({ state: "partial", from, to, usedBytes: 1000, thresholdReached: null });
    expect(dailyUsage([legacy], time, 500)).toMatchObject({ state: "partial", usedBytes: 2000, thresholdReached: null });
    expect(dailyUsage([early, zero, legacy], time, 500)).toMatchObject({
      state: "complete", usedBytes: 0, thresholdReached: false, asOf: to, source: { kind: "demo" },
    });
    const gap = { ...row("gap", "gap", time, { feed: "usage" }), freshness: { state: "unavailable", reason: "entitlement_denied" } } as const;
    expect(dailyUsage([legacy, gap], time, 500)).toMatchObject({ state: "partial", reason: "entitlement_denied", thresholdReached: null });
  });

  it("clips intervals to a half-open weekly window and excludes repeated IDs", () => {
    const a = { id: "a", from: 5, to: 25 };
    expect(weeklyEvents([a, a, { id: "b", from: 20, to: 20 }, { id: "c", from: 10, to: 10 }], 10, 20))
      .toEqual([{ id: "a", from: 10, to: 20 }, { id: "c", from: 10, to: 10 }]);
  });
});

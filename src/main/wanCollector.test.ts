import { describe, expect, it, vi } from "vitest";
import { composeBackend } from "../core/backend";
import { createDemoBackend } from "../core/demo";
import { createEngine } from "../core/engine";
import { createMonitoringCollector } from "../core/monitoring/collector";
import { MONITORING_INTERVAL_MS } from "../core/monitoring/source";
import { memoryMonitoringStore } from "../core/monitoring/store";
import type { MonitoringData } from "../core/monitoring/types";
import { bindDesktopWan, DESKTOP_WAN_BINDING_PREFERENCE } from "../core/wan/desktopBinding";
import { readWanMonitoringHistory, WAN_PROBE_VIEWPOINT_PREFERENCE } from "../core/wan/monitoring";
import { buildWanTimeline } from "../core/wan/timeline";
import { createHostWanCollector } from "./wanCollector";
import { startAppMonitoring } from "./monitoring";
import type { DesktopWanLan, DesktopWanTransport } from "./wanTransport";

const SITE = "fictional-site";
const OTHER = "second-fictional-site";
const AT = Date.UTC(2026, 11, 4);
const lan = { interfaceName: "en0", sourceIp: "192.168.42.20", gatewayIp: "192.168.42.1", gatewayMac: "02:00:00:00:42:01", prefixLength: 24 } satisfies DesktopWanLan;
const changedLan = { ...lan, gatewayMac: "02:00:00:00:42:99" };
const gateway = { isGateway: true, kind: "eero", mac: lan.gatewayMac } as const;
const routes = { lan: { subnet: "192.168.42.0/24", gateway: lan.gatewayIp, size: 256,
  pool: { start: "192.168.42.10", end: "192.168.42.250", size: 241, leased: 1 },
  staticRange: { start: "192.168.42.2", end: "192.168.42.9" },
} };

function preferences(): MonitoringData {
  const binding = bindDesktopWan(SITE, { id: SITE, connectionMode: "nat" }, routes, [gateway], lan);
  if (!binding) throw new Error("Fixture could not bind");
  return { enabled: true, [DESKTOP_WAN_BINDING_PREFERENCE]: binding, [WAN_PROBE_VIEWPOINT_PREFERENCE]: binding.viewpoint };
}

const reply = { outcome: "reply", latencyMs: 12 } as const;

function fixture() {
  return {
    readLan: vi.fn<DesktopWanTransport["readLan"]>().mockResolvedValue(lan),
    attempt: vi.fn<DesktopWanTransport["attempt"]>().mockResolvedValue(reply),
  };
}

describe("bound host WAN collection", () => {
  it("keeps an empty default and refuses bridged, ambiguous and cross-site proof", async () => {
    expect(bindDesktopWan(SITE, { id: SITE, connectionMode: "bridged" }, routes, [gateway], lan)).toBeNull();
    expect(bindDesktopWan(SITE, { id: SITE, connectionMode: "nat" }, routes, [gateway, gateway], lan)).toBeNull();
    expect(bindDesktopWan(SITE, { id: SITE, connectionMode: "nat" }, routes, [gateway], changedLan)).toBeNull();
    const io = fixture();
    const host = createHostWanCollector(io, () => AT);
    const signal = new AbortController().signal;
    await expect(host.collect(SITE, AT, async () => ({ enabled: true }), signal)).resolves.toBeNull();
    expect(io.readLan).not.toHaveBeenCalled();
    const stored = preferences();
    await expect(host.collect(OTHER, AT, async () => stored, signal)).resolves.toMatchObject({
      kind: "gap", data: { networkId: OTHER, lostBinding: true },
    });
    expect(io.attempt).not.toHaveBeenCalled();
  });

  it("persists only bound samples and a reasoned gap with one slot per minute", async () => {
    let now = AT;
    const io = fixture();
    const store = memoryMonitoringStore({ now: () => now });
    await store.update(SITE, (partition) => { partition.preferences = preferences(); });
    const host = createHostWanCollector(io, () => now, () => now - AT);
    const collect = createMonitoringCollector({
      store, clock: { now: () => now, setTimeout, clearTimeout }, listNetworks: async () => [SITE, OTHER],
      async collect(id, at, signal) {
        const row = await host.collect(id, at, () => store.readPreferences!(id), signal);
        return row ? [row] : [];
      },
    });
    await collect.runOnce();
    expect(io.attempt).toHaveBeenCalledTimes(15);
    now += 10_000;
    await collect.runOnce();
    expect(io.attempt).toHaveBeenCalledTimes(15);
    now = AT + MONITORING_INTERVAL_MS;
    await collect.runOnce();
    expect(io.attempt).toHaveBeenCalledTimes(30);
    now += MONITORING_INTERVAL_MS;
    io.readLan.mockResolvedValue(changedLan);
    await collect.runOnce();
    expect(io.attempt).toHaveBeenCalledTimes(30);
    const timeline = buildWanTimeline(readWanMonitoringHistory(await store.read(SITE), {
      networkId: SITE, from: AT, to: now + 1, maxSampleGapMs: 90_000, correlationWindowMs: 0,
    }, "host"));
    expect(timeline.samples).toMatchObject([
      { observedAt: AT, origin: "desktop-local", state: "healthy" },
      { observedAt: AT + MONITORING_INTERVAL_MS, origin: "desktop-local", state: "healthy" },
    ]);
    expect(timeline.gaps).toContainEqual({ from: now, to: now + 1, reason: "binding-unavailable" });
    expect((await store.read(OTHER)).observations).toEqual([]);
    await collect.stop();
  });

  it("drops readings when the local route changes during a probe", async () => {
    const io = fixture();
    io.readLan.mockResolvedValueOnce(lan).mockResolvedValueOnce(changedLan);
    const host = createHostWanCollector(io, () => AT);
    const stored = preferences();
    const row = await host.collect(SITE, AT, async () => stored, new AbortController().signal);
    expect(row).toMatchObject({ kind: "gap", data: { lostBinding: true } });
    expect(row?.data).not.toHaveProperty("targets");
  });

  it("aborts active attempts when the shared collector suspends", async () => {
    const io = fixture();
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const signals: AbortSignal[] = [];
    io.attempt.mockImplementation(async (_route, _endpoint, signal) => {
      signals.push(signal);
      start();
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ outcome: "unavailable" }), { once: true });
      });
    });
    const store = memoryMonitoringStore({ now: () => AT });
    await store.update(SITE, (partition) => { partition.preferences = preferences(); });
    const host = createHostWanCollector(io, () => AT);
    const collect = createMonitoringCollector({
      store, clock: { now: () => AT, setTimeout, clearTimeout }, listNetworks: async () => [SITE],
      async collect(id, at, signal) {
        const row = await host.collect(id, at, () => store.readPreferences!(id), signal);
        return row ? [row] : [];
      },
    });
    const running = collect.runOnce();
    await started;
    await collect.suspend();
    await running;
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect((await store.read(SITE)).observations.every((row) => row.kind !== "wan-quality")).toBe(true);
    await collect.stop();
  });

  it.each(["wan.probe.set", "monitoring.settings.set"])("sends nothing when %s opts out while provider collection is pending", async (id) => {
    const site = "4821907";
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const demo = createDemoBackend();
    const backend = composeBackend("eero", {
      ...demo,
      network: { ...demo.network, async health(networkId) {
        enter();
        await wait;
        return demo.network.health(networkId);
      } },
    });
    const io = fixture();
    const binding = bindDesktopWan(site, { id: site, connectionMode: "nat" }, routes, [gateway], lan)!;
    const store = memoryMonitoringStore();
    await store.update(site, (partition) => {
      partition.preferences = { enabled: true, [DESKTOP_WAN_BINDING_PREFERENCE]: binding, [WAN_PROBE_VIEWPOINT_PREFERENCE]: binding.viewpoint };
    });
    let running: ReturnType<typeof startAppMonitoring> | undefined;
    const engine = createEngine({
      backend, monitoring: store,
      host: { actions: { wanProbe: { readLan: io.readLan, changed: (networkId) => running?.probeChanged(networkId) } } },
    });
    const read = vi.spyOn(store, "readPreferences");
    running = startAppMonitoring(engine, undefined, io);
    try {
      await entered;
      expect(await engine.execute(id, { networkId: site, enabled: false })).toMatchObject({ ok: true });
      release();
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(site));
      expect(io.readLan).not.toHaveBeenCalled();
      expect(io.attempt).not.toHaveBeenCalled();
    } finally {
      release();
      await running.stop();
    }
  });

  it.each([
    { title: "monitoring is disabled", change: (current: MonitoringData) => ({ ...current, enabled: false }) },
    { title: "the site is rebound", change: () => preferences() },
  ])("cancels a pending attempt from a different process when $title", async ({ change }) => {
    const io = fixture();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const signals: AbortSignal[] = [];
    io.attempt.mockImplementation(async (_route, _endpoint, signal) => {
      signals.push(signal);
      enter();
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: "unavailable" }), { once: true }));
    });
    let current = preferences();
    const host = createHostWanCollector(io, () => AT);
    const result = host.collect(SITE, AT, async () => current, new AbortController().signal);
    await entered;
    current = change(current);
    await expect(result).resolves.toBeNull();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});

import { describe, expect, it, vi } from "vitest";
import { composeBackend } from "../backend";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import type { AlertConfiguration } from "../ops/config-store";
import type { DeliveryTransport } from "../ops/delivery";
import { siteWanEvidence } from "../ops/monitoring";
import { SiteOperations } from "../ops/operations";
import { DESKTOP_WAN_BINDING_PREFERENCE, type DesktopWanLan } from "../wan/desktopBinding";
import { encodeWanMonitoringObservation, WAN_PROBE_VIEWPOINT_PREFERENCE, WAN_QUALITY_FEED } from "../wan/monitoring";
import { assessWanQuality } from "../wan/quality";
import type { WanDesktopStatus } from "./wanProbe";

const SITE = "4821907";
const campus = { interfaceName: "en0", sourceIp: "192.168.40.30", gatewayIp: "192.168.40.1", gatewayMac: "02:00:00:00:40:01", prefixLength: 24 } satisfies DesktopWanLan;

function gatewayOutage(observedAt: number, viewpoint: string) {
  const sample = assessWanQuality({
    networkId: SITE, origin: "desktop-local", observedAt,
    targets: (["gateway", "external", "external", "dns", "eero-cloud"] as const).map((target, i) => ({
      target, targetId: String(i), attempted: 3, received: target === "gateway" ? 0 : 3,
      latencyMs: target === "gateway" ? null : 2, jitterMs: target === "gateway" ? null : 0,
    })),
  });
  return encodeWanMonitoringObservation(sample, { kind: "host", viewpoint }, observedAt);
}

function setupAlerts(clock: () => number, hooks: {
  beforeCommit?: () => Promise<void>;
  beforeDelivery?: () => Promise<void>;
  transport?: DeliveryTransport;
} = {}) {
  const rule = {
    id: "gateway-down", siteId: SITE, metric: "gatewayUnreachable", threshold: 1, recoveryThreshold: 0,
    durationMs: 0, maxSampleAgeMs: 90_000,
  } as const;
  const destinations = hooks.transport ? [{ kind: "webhook" as const, endpoint: "https://receiver.invalid/" }] : [];
  const configuration: AlertConfiguration = {
    rules: [rule], destinations, checkpoints: [], activatedAt: [{ ruleId: rule.id, at: clock() }], events: [],
  };
  let awaitingDelivery = !!hooks.beforeDelivery;
  const operations = new SiteOperations({
    source: {
      membership: async () => [{ id: SITE, name: "Fixture site", accountId: "fixture-account", manageAlerts: true }],
      read: async () => { throw new Error("No upstream requests in this fixture"); },
    },
    configuration: {
      async read() {
        if (awaitingDelivery && configuration.events.length) {
          awaitingDelivery = false;
          await hooks.beforeDelivery?.();
        }
        return structuredClone(configuration);
      },
      async update(_account, _site, mutate) {
        await hooks.beforeCommit?.();
        mutate(configuration);
        return structuredClone(configuration);
      },
    },
    allowedDestinations: destinations,
    delivery: hooks.transport ? { transport: hooks.transport } : undefined,
    now: clock,
  });
  return { operations, configuration };
}

async function evaluateAlerts(engine: ReturnType<typeof createEngine>, operations: SiteOperations, now: number) {
  const evidence = await siteWanEvidence(engine.monitoring, "host", SITE, now);
  await operations.consumeCollected(SITE, evidence.measurements, evidence.collectionIsCurrent, evidence.observationStartedAt);
}

function setup(scope: "ui" | "cli" = "ui", clock = Date.now) {
  const demo = createDemoBackend({ clock });
  const backend = composeBackend("eero", {
    auth: demo.auth,
    eero: { ...demo.eero, async list(id) {
      return (await demo.eero.list(id)).map((eero) => eero.isGateway && id === SITE ? { ...eero, mac: campus.gatewayMac } : eero);
    } },
    network: demo.network,
    routing: { ...demo.routing, async get(id) {
      const result = await demo.routing.get(id);
      return id === SITE && result.lan ? { ...result, lan: { ...result.lan, subnet: "192.168.40.0/24", gateway: campus.gatewayIp } } : result;
    } },
  });
  const readLan = vi.fn<(signal: AbortSignal) => Promise<DesktopWanLan | null>>().mockResolvedValue(campus);
  const changed = vi.fn<(site: string) => void>();
  const engine = createEngine({ backend, clock, surface: scope, enforceAccess: false, host: { actions: { wanProbe: { readLan, changed } } } });
  return { engine, readLan, changed };
}

describe("desktop WAN probe configuration", () => {
  it("defaults off without reading routes and pairs only the expressly selected site", async () => {
    const { engine, readLan, changed } = setup();
    expect(await engine.execute<WanDesktopStatus>("wan.probe.get", { networkId: SITE })).toMatchObject({
      ok: true, result: { canConfigure: true, configured: false, state: "off" },
    });
    expect(readLan).not.toHaveBeenCalled();
    expect((await engine.monitoring.read(SITE)).preferences).toEqual({});
    expect(await engine.execute("wan.probe.set", { networkId: "Lake Cabin", enabled: true })).toMatchObject({ ok: false });
    expect(changed).not.toHaveBeenCalled();
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toEqual({ ok: true, result: { enabled: true } });
    expect(changed).toHaveBeenCalledExactlyOnceWith(SITE);
    const { preferences } = await engine.monitoring.read(SITE);
    expect(preferences).toMatchObject({ wanProbeRevision: 1, [WAN_PROBE_VIEWPOINT_PREFERENCE]: expect.stringMatching(/^desktop:/) });
    expect(JSON.stringify(preferences)).not.toMatch(/192\.168|02:00:00|en0/);
    expect(await engine.execute<WanDesktopStatus>("wan.probe.get", { networkId: SITE })).toMatchObject({
      ok: true, result: { configured: true, state: "monitoring-paused" },
    });

    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: false })).toEqual({ ok: true, result: { enabled: false } });
    const cleared = (await engine.monitoring.read(SITE)).preferences;
    expect(cleared).not.toHaveProperty(DESKTOP_WAN_BINDING_PREFERENCE);
    expect(cleared[WAN_PROBE_VIEWPOINT_PREFERENCE]).toBe(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE]);
    expect(cleared.wanProbeRevision).toBe(2);
  });

  it("rejects a changed LAN during binding, missing gateway evidence and non-window callers", async () => {
    const { engine, readLan } = setup();
    readLan.mockResolvedValueOnce(campus).mockResolvedValueOnce({ ...campus, sourceIp: "192.168.40.31" });
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect((await engine.monitoring.read(SITE)).preferences).toEqual({});
    readLan.mockResolvedValueOnce(null);
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    const cli = setup("cli");
    expect(await cli.engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(cli.readLan).not.toHaveBeenCalled();
  });

  it("ends old coverage on opt-out and retains historical evidence without switching the selected viewpoint", async () => {
    let time = Date.UTC(2026, 11, 4, 12);
    const { engine, changed } = setup("ui", () => time);
    const command = { networkId: SITE };
    expect(await engine.execute("monitoring.settings.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    const sampleAt = time - 1_000;
    const { preferences } = await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      observations.push(gatewayOutage(sampleAt, String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE])));
    });
    const viewpoint = preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
    expect(await engine.execute("wan.probe.get", command)).toMatchObject({ ok: true, result: { state: "sampling" } });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: false })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.get", command)).toMatchObject({ ok: true, result: { state: "off" } });
    const disabledAt = time;
    expect(await engine.execute("monitoring.get", command)).toMatchObject({ ok: true, result: {
      current: [expect.objectContaining({ state: "unobserved", from: disabledAt, source: { kind: "host", viewpoint } })],
      outages: [expect.objectContaining({ state: "gateway", from: sampleAt, to: disabledAt })],
    } });
    expect(await engine.execute("wan.history", command)).toMatchObject({ ok: true, result: {
      latestSample: null, evidence: { qualitySampleCount: 1 },
    } });
    time += 5;
    expect(await engine.execute("wan.history", command)).toMatchObject({
      ok: true, result: {
        availability: "recorded", latestSample: null, evidence: { qualitySampleCount: 1 },
        timeline: {
          incidents: [expect.objectContaining({ firstObservedAt: sampleAt, ending: "sampling-gap" })],
          gaps: expect.arrayContaining([{ from: disabledAt, to: time, reason: "lifecycle-gap" }]),
        },
      },
    });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: false })).toMatchObject({ ok: true });
    const disabled = await engine.monitoring.read(SITE);
    expect(disabled.preferences[WAN_PROBE_VIEWPOINT_PREFERENCE]).toBe(viewpoint);
    expect(disabled.observations).toEqual([expect.objectContaining({ observedAt: sampleAt }), expect.objectContaining({
      kind: "gap", observedAt: disabledAt, collectedAt: disabledAt, source: { kind: "host", viewpoint },
      data: expect.objectContaining({ networkId: SITE, feed: WAN_QUALITY_FEED, from: disabledAt, to: disabledAt + 1, bindingEnded: true }),
    })]);
    expect(changed).toHaveBeenCalledTimes(3);
    time += 10;
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("monitoring.get", command)).toMatchObject({ ok: true, result: {
      outages: expect.arrayContaining([expect.objectContaining({ state: "unobserved", from: disabledAt, to: time, source: { kind: "host", viewpoint } })]),
    } });
  });

  it("marks the previous viewpoint on rebind and starts a new viewpoint without old samples", async () => {
    let time = Date.UTC(2026, 11, 4, 12);
    const { engine, readLan } = setup("ui", () => time);
    const command = { networkId: SITE };
    expect(await engine.execute("monitoring.settings.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    const { preferences } = await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      observations.push(gatewayOutage(time - 1_000, String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE])));
    });
    const previous = preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect((await engine.monitoring.read(SITE)).observations).toHaveLength(1);
    const lostAt = time;
    await engine.monitoring.update(SITE, ({ observations }) => observations.push({
      id: "fixture-lost-binding",
      kind: "gap", source: { kind: "host", viewpoint: String(previous) },
      observedAt: lostAt, collectedAt: lostAt,
      freshness: { state: "unavailable", reason: "Desktop LAN binding unavailable" },
      data: { networkId: SITE, feed: WAN_QUALITY_FEED, from: lostAt, to: lostAt + 1, lostBinding: true, reason: "source-unavailable" },
    }));
    expect(await engine.execute("wan.probe.get", command)).toMatchObject({ ok: true, result: { state: "binding-unavailable" } });
    expect(await engine.execute("wan.history", command)).toMatchObject({ ok: true, result: {
      latestSample: null, evidence: { qualitySampleCount: 1 },
    } });
    readLan.mockResolvedValue({ ...campus, sourceIp: "192.168.40.31" });
    time += 10;
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.get", command)).toMatchObject({ ok: true, result: { state: "awaiting-sample" } });
    expect(await engine.execute("wan.history", command)).toMatchObject({
      ok: true, result: { availability: "unavailable", latestSample: null, evidence: { qualitySampleCount: 0 } },
    });
    const rebound = await engine.monitoring.read(SITE);
    const selected = rebound.preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
    expect(selected).not.toBe(previous);
    expect(rebound.observations).toHaveLength(4);
    expect(rebound.observations).toContainEqual(expect.objectContaining({
      kind: "gap", source: { kind: "host", viewpoint: previous }, data: expect.objectContaining({ from: time, to: time + 1 }),
    }));
    expect(rebound.observations).toContainEqual(expect.objectContaining({
      kind: "gap", source: { kind: "host", viewpoint: selected },
      data: expect.objectContaining({ from: time, bindingStart: true }),
    }));
    const reboundAt = time;
    time += 20;
    expect(await engine.execute("monitoring.get", command)).toMatchObject({ ok: true, result: {
      current: [expect.objectContaining({ state: "unobserved", from: reboundAt, to: time, source: { kind: "host", viewpoint: selected } })],
      outages: [
        expect.objectContaining({ state: "unobserved", from: reboundAt, to: time, source: { kind: "host", viewpoint: selected } }),
        expect.objectContaining({ state: "unobserved", from: lostAt, to: reboundAt, source: { kind: "host", viewpoint: previous } }),
        expect.objectContaining({ state: "gateway", from: lostAt - 1_000, to: lostAt, source: { kind: "host", viewpoint: previous } }),
      ],
    } });
    const csv = await engine.execute<string>("monitoring.export", command);
    if (!csv.ok) throw new Error(csv.error.message);
    expect(csv.result).toMatch(/gateway,inferred,host[^\n]+Probe 1/);
    expect(csv.result).toMatch(/unobserved,unobserved,host[^\n]+Probe 2/);
    expect(csv.result).not.toMatch(/desktop:/);
    expect(await engine.execute("wan.evidence.export", command)).toMatchObject({
      ok: true, result: { qualitySampleCount: 0 },
    });
  });

  it.each(["monitoring.settings.set", "wan.probe.set"])("does not commit alerts delayed past %s opt-out", async (optOut) => {
    let time = Date.UTC(2026, 11, 4, 12);
    const clock = () => time;
    const { engine } = setup("ui", clock);
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const wait = new Promise<void>((resolve) => { resume = resolve; });
    const { operations, configuration } = setupAlerts(clock, { beforeCommit: async () => {
      enter();
      await wait;
    } });
    const command = { networkId: SITE };
    await operations.collectionSites();
    expect(await engine.execute("monitoring.settings.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    time += 1_000;
    await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      observations.push(gatewayOutage(time, String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE])));
    });
    const evaluating = evaluateAlerts(engine, operations, time);
    await entered;
    try {
      expect(await engine.execute(optOut, { ...command, enabled: false })).toMatchObject({ ok: true });
    } finally {
      resume();
    }
    await evaluating;
    expect(configuration.events).toEqual([]);
    expect(configuration.checkpoints).toEqual([]);
  });

  it("rechecks the viewpoint before dispatching a persisted alert", async () => {
    let time = Date.UTC(2026, 11, 4, 12);
    const clock = () => time;
    const { engine, readLan } = setup("ui", clock);
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const wait = new Promise<void>((resolve) => { resume = resolve; });
    const transport = vi.fn<DeliveryTransport>().mockResolvedValue("delivered");
    const { operations, configuration } = setupAlerts(clock, { transport, beforeDelivery: async () => {
      enter();
      await wait;
    } });
    const command = { networkId: SITE };
    await operations.collectionSites();
    expect(await engine.execute("monitoring.settings.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    time += 1_000;
    await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      observations.push(gatewayOutage(time, String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE])));
    });
    await evaluateAlerts(engine, operations, time);
    await entered;
    try {
      readLan.mockResolvedValue({ ...campus, sourceIp: "192.168.40.31" });
      expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    } finally {
      resume();
    }
    await vi.waitFor(async () => expect((await operations.detail(SITE)).delivery).toEqual([
      { kind: "webhook", result: { status: "disabled", attempts: 0 } },
    ]));
    expect(configuration.events.map(({ kind }) => kind)).toEqual(["breach"]);
    expect(transport).not.toHaveBeenCalled();
  });

  it("ends alert evaluation at rebind without reporting a recovery on the new viewpoint", async () => {
    let time = Date.UTC(2026, 11, 4, 12);
    const clock = () => time;
    const { engine, readLan } = setup("ui", clock);
    const { operations, configuration } = setupAlerts(clock);
    const command = { networkId: SITE };
    await operations.collectionSites();
    expect(await engine.execute("monitoring.settings.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    time += 1_000;
    await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      observations.push(gatewayOutage(time, String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE])));
    });
    await evaluateAlerts(engine, operations, time);
    expect(configuration.events.map(({ kind }) => kind)).toEqual(["breach"]);
    expect(configuration.checkpoints[0]?.state.incident).toBeDefined();

    readLan.mockResolvedValue({ ...campus, sourceIp: "192.168.40.31" });
    expect(await engine.execute("wan.probe.set", { ...command, enabled: true })).toMatchObject({ ok: true });
    // Skip evaluation at the cutoff to reproduce waking up after the first
    // verified reading on the new LAN. The durable boundary still applies.
    time += 30_000;
    await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      const viewpoint = String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE]);
      const sample = assessWanQuality({
        networkId: SITE, origin: "desktop-local", observedAt: time,
        targets: (["gateway", "external", "external", "dns", "eero-cloud"] as const).map((target, index) => ({
          target, targetId: String(index), attempted: 3, received: 3, latencyMs: 2, jitterMs: 0,
        })),
      });
      observations.push(encodeWanMonitoringObservation(sample, { kind: "host", viewpoint }, time));
    });
    await evaluateAlerts(engine, operations, time);
    expect(configuration.events.map(({ kind }) => kind)).toEqual(["breach"]);
    expect(configuration.checkpoints[0]?.state).toMatchObject({ lastSample: { at: time, value: 0 } });
    expect(configuration.checkpoints[0]?.state.incident).toBeUndefined();
    time += 1;
    expect(await engine.execute("wan.evidence.export", command)).toMatchObject({ ok: true, result: {
      qualitySampleCount: 1, incidents: [],
    } });
  });

  it.each(["demo", "fake"] as const)("leaves %s probe fixtures alone", async (kind) => {
    const demo = createDemoBackend();
    const backend = kind === "demo" ? demo : { ...composeBackend("eero", demo), fake: true as const };
    const readLan = vi.fn();
    const engine = createEngine({ backend, host: { actions: { wanProbe: { readLan, changed: vi.fn() } } } });
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toMatchObject({
      ok: false, error: { code: "access_denied" },
    });
    expect(readLan).not.toHaveBeenCalled();
    expect(await engine.monitoring.read(SITE)).toEqual({ preferences: {}, observations: [] });
  });
});

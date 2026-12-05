import { describe, expect, it, vi } from "vitest";
import { composeBackend } from "../backend";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import { DESKTOP_WAN_BINDING_PREFERENCE, type DesktopWanLan } from "../wan/desktopBinding";
import { encodeWanMonitoringObservation, WAN_PROBE_VIEWPOINT_PREFERENCE } from "../wan/monitoring";
import { assessWanQuality } from "../wan/quality";
import type { WanDesktopStatus } from "./wanProbe";

const SITE = "4821907";
const campus = { interfaceName: "en0", sourceIp: "192.168.40.30", gatewayIp: "192.168.40.1", gatewayMac: "02:00:00:00:40:01", prefixLength: 24 } satisfies DesktopWanLan;

function setup(scope: "ui" | "cli" = "ui") {
  const demo = createDemoBackend();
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
  const engine = createEngine({ backend, surface: scope, enforceAccess: false, host: { actions: { wanProbe: { readLan, changed } } } });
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

  it("keeps history when disabled and separates a new LAN binding from the old viewpoint", async () => {
    const { engine, readLan } = setup();
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toMatchObject({ ok: true });
    const at = Date.now() - 1_000;
    await engine.monitoring.update(SITE, ({ preferences, observations }) => {
      const viewpoint = String(preferences[WAN_PROBE_VIEWPOINT_PREFERENCE]);
      const sample = assessWanQuality({
        networkId: SITE, origin: "desktop-local", observedAt: at, targets: [
          { target: "gateway", targetId: "bound-fixture", attempted: 3, received: 3, latencyMs: 2, jitterMs: 0 },
        ],
      });
      observations.push(encodeWanMonitoringObservation(sample, { kind: "host", viewpoint }, at));
    });
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: false })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.history", { networkId: SITE })).toMatchObject({
      ok: true, result: { availability: "recorded", evidence: { qualitySampleCount: 1 } },
    });
    readLan.mockResolvedValue({ ...campus, sourceIp: "192.168.40.31" });
    expect(await engine.execute("wan.probe.set", { networkId: SITE, enabled: true })).toMatchObject({ ok: true });
    expect(await engine.execute("wan.history", { networkId: SITE })).toMatchObject({
      ok: true, result: { availability: "unavailable", evidence: { qualitySampleCount: 0 } },
    });
    expect((await engine.monitoring.read(SITE)).observations).toHaveLength(1);
  });
});

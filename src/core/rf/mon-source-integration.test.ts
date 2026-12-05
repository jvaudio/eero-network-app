import { describe, expect, it, vi } from "vitest";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import { createMonitoringSource, MONITORING_INTERVAL_MS } from "../monitoring/source";
import { memoryMonitoringStore } from "../monitoring/store";
import { DEVICE_ASSOCIATION_FEED } from "../monitoring/types";

describe("EERO-43 full path using the exact EERO-22 collector source", () => {
  it("reads the shared inventory once per observation and displays a bounded association change", async () => {
    const networkId = "4821907";
    const deviceId = "024d55100001";
    let now = Date.parse("2026-12-04T18:00:00Z");
    const initial = now;
    const store = memoryMonitoringStore({ now: () => now });
    const demo = createDemoBackend({ clock: () => now });
    let moved = false;
    const list = vi.fn(async (net: string) => (await demo.device.list(net)).map((device) => device.id !== deviceId ? device : {
      ...device, connected: true, eeroId: moved ? "80012" : "80011", band: moved ? "6" as const : "5" as const,
      signal: { dbm: moved ? -52 : -78, bars: 4 },
      link: { rxMbps: moved ? 720 : 360, txMbps: moved ? 620 : 270, widthMhz: 80, standard: "11ax", snr: null, retryPct: null, streams: 2 },
    }));
    const engine = createEngine({ backend: { ...demo, device: { ...demo.device, list } }, clock: () => now, monitoring: store });
    const source = createMonitoringSource({ engine, store, now: () => now });
    const commands = vi.spyOn(engine, "execute");
    await store.update(networkId, ({ preferences }) => { preferences.watchedDevices = [deviceId]; });
    const collect = async () => {
      const rows = await source.collect(networkId, now);
      expect(rows.find((row) => row.kind === DEVICE_ASSOCIATION_FEED)?.data).toMatchObject({ scope: "watched" });
      await store.update(networkId, ({ observations }) => { observations.push(...rows); });
    };
    await collect();
    now += MONITORING_INTERVAL_MS;
    moved = true;
    await collect();
    const reads = list.mock.calls.length;
    expect(commands.mock.calls.filter(([id]) => id === "device.list")).toHaveLength(2);
    expect(await engine.execute("device.roaming.history", { networkId, device: deviceId })).toMatchObject({
      ok: true, result: { status: "available", events: [{
        kind: "roam", certainty: "inferred", startMs: initial, endMs: now, apChanged: true, bandChanged: true, provenance: ["demo"],
        before: { apId: "80011", band: "5", signalDbm: -78, rxMbps: 360, txMbps: 270 },
        after: { apId: "80012", band: "6", signalDbm: -52, rxMbps: 720, txMbps: 620 },
      }] },
    });
    expect(list).toHaveBeenCalledTimes(reads);
    const networks = await engine.execute<{ id: string }[]>("network.list");
    if (!networks.ok) throw new Error("Demo networks unavailable");
    const other = networks.result.find(({ id }) => id !== networkId);
    if (!other) throw new Error("Second demo network missing");
    expect(await engine.execute("device.roaming.history", { networkId: other.id, device: deviceId })).toEqual({
      ok: true, result: { status: "available", events: [] },
    });
  });
});

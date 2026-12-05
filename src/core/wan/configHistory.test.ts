import { describe, expect, it } from "vitest";
import type { WanHistoryResult } from "../commands/wan";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import { CONFIG_SNAPSHOT_FEED, memoryMonitoringStore } from "../monitoring/store";
import type { RecoverySnapshot, RestorePreview, RestoreResult } from "../recovery";
import { createWanConfigCollector, WAN_SNAPSHOT_INTERVAL_MS } from "./configHistory";

const SITE = "4821907";
const START = Date.UTC(2026, 11, 2, 12);

async function ok<T>(pending: Promise<{ ok: true; result: T } | { ok: false; error: unknown }>): Promise<T> {
  const result = await pending;
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.result;
}

describe("scheduled configuration history", () => {
  it("records only due snapshots and restores a tracked setting through the existing recovery commands", async () => {
    let now = START;
    const clock = () => now;
    const engine = createEngine({ backend: createDemoBackend({ clock }), clock });
    const collect = createWanConfigCollector(engine, "demo", clock);
    const profile = { kind: "profile", name: "Scheduled snapshot fixture" } as const;
    const persist = async () => {
      const observation = await collect(SITE, now);
      if (observation) await engine.monitoring.update(SITE, ({ observations }) => { observations.push(observation); });
      return observation;
    };

    await ok(engine.execute("profile.create", { networkId: SITE, name: profile.name }));
    expect(await persist()).toMatchObject({ kind: CONFIG_SNAPSHOT_FEED, observedAt: START });
    now += WAN_SNAPSHOT_INTERVAL_MS / 2;
    expect(await persist()).toBeNull();
    await ok(engine.execute("profile.delete", { networkId: SITE, profile: profile.name, confirm: true }));
    now = START + WAN_SNAPSHOT_INTERVAL_MS;
    expect(await persist()).toMatchObject({ kind: CONFIG_SNAPSHOT_FEED, observedAt: now });
    now += 1;
    const changed = await ok(engine.execute<WanHistoryResult>("wan.history", { networkId: SITE }));
    expect(changed.configuration[0]).toMatchObject({
      previousObservedAt: START,
      changes: [{ kind: "removed", actor: null, settingId: expect.stringMatching(/^profile:/) }],
    });
    expect(changed.timeline.events).toContainEqual(expect.objectContaining({ kind: "configuration", source: "configuration", previousObservedAt: START }));

    const snapshot = await ok(engine.execute<RecoverySnapshot>("wan.config.snapshot", { networkId: SITE, observedAt: START }));
    expect(snapshot.items).toContainEqual(profile);
    expect(await engine.execute("wan.config.snapshot", { networkId: "Lake Cabin", observedAt: START })).toMatchObject({
      ok: false, error: { code: "bad_params" },
    });
    const preview = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId: SITE, snapshot }));
    const wanted = preview.rows.find((row) => row.status === "add");
    if (!wanted) throw new Error("The fixture profile did not produce a restorable entry");
    const restored = await ok(engine.execute<RestoreResult>("recovery.restore.apply", {
      networkId: SITE, snapshot, selected: [wanted.key], previewToken: preview.previewToken, confirm: true,
    }));
    expect(restored.rows).toMatchObject([{ status: "applied" }]);
    now = START + 2 * WAN_SNAPSHOT_INTERVAL_MS;
    expect(await persist()).toMatchObject({ kind: CONFIG_SNAPSHOT_FEED });
    const after = await ok(engine.execute<WanHistoryResult>("wan.history", { networkId: SITE }));
    expect(after.configuration[0]?.changes).toMatchObject([{ kind: "added", actor: null }]);
    const report = await ok(engine.execute<WanHistoryResult["evidence"]>("wan.evidence.export", { networkId: SITE }));
    expect(JSON.stringify(report)).not.toMatch(/Scheduled snapshot fixture|configuration|networkId/);
  });

  it("bounds configuration rows independently of general observation retention", async () => {
    const store = memoryMonitoringStore({ now: () => START, maxRecords: 100 });
    const source = { kind: "demo", viewpoint: "recovery-snapshot" } as const;
    const freshness = { state: "historical" } as const;
    const result = await store.update(SITE, ({ observations }) => {
      for (let index = 0; index < 31; index++) {
        const at = START - 31 + index;
        observations.push({ id: String(index), kind: CONFIG_SNAPSHOT_FEED, observedAt: at, collectedAt: at, source, freshness, data: {} });
      }
      observations.push({ id: "presence", kind: "presence", observedAt: START - 100, collectedAt: START - 100, source, freshness, data: {} });
    });
    expect(result.observations).toHaveLength(31);
    expect(result.observations.some(({ id }) => id === "0")).toBe(false);
    expect(result.observations[0]?.id).toBe("presence");
  });
});

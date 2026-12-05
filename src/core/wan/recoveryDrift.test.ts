import { describe, expect, it } from "vitest";
import { createDemoBackend } from "../demo";
import { createEngine } from "../engine";
import type { ExecuteResult } from "../errors";
import {
  observeRecoverySnapshot,
  type RecoveryObservation,
  type RecoverySnapshot,
  type RestorePreview,
  type RestoreResult,
} from "../recovery";
import { compareRecoveryObservations, type TimedRecoveryObservation } from "./recoveryDrift";

const networkId = "4821907";

function timed(observedAt: number, observation: RecoveryObservation): TimedRecoveryObservation {
  return { ...observation, networkId, observedAt, source: "synthetic" };
}

async function ok<T>(result: Promise<ExecuteResult<T>>): Promise<T> {
  const outcome = await result;
  if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
  return outcome.result;
}

describe("recovery observation drift", () => {
  it("reports a redacted change window, compares normalized values, and excludes reference rows", () => {
    const prior = {
      kind: "reservation", deviceMac: "AA-BB-CC-DD-EE-FF", ip: "192.0.2.42", description: " Fixture ",
    } as const;
    const reference = { kind: "blocked_device", deviceMac: prior.deviceMac } as const;
    const before = timed(10, { coveredKinds: ["reservation"], snapshot: { version: 1, items: [prior, reference] } });
    const after = timed(20, { coveredKinds: ["reservation"], snapshot: { version: 1, items: [
      { ...prior, deviceMac: "aabbccddeeff", description: "Fixture", ip: "192.0.2.43" },
    ] } });
    const diff = compareRecoveryObservations(before, after);
    expect(diff).toEqual({ status: "compared", unavailableSettingIds: [], changes: [{
      settingId: expect.stringMatching(/^reservation:[0-9a-f]{64}$/),
      kind: "changed", lastObservedBefore: 10, firstObservedAfter: 20, reportedAt: null, actor: null, source: "synthetic",
    }] });
    expect(JSON.stringify(diff)).not.toMatch(/aa.?bb.?cc.?dd.?ee.?ff|192\.0\.2\.|Fixture/i);
    expect(compareRecoveryObservations(before, { ...after, snapshot: { version: 1, items: [
      { ...prior, deviceMac: "aabbccddeeff", description: "Fixture" },
    ] } })).toEqual({ status: "compared", changes: [], unavailableSettingIds: [] });
    expect(compareRecoveryObservations(before, { ...after, networkId: "other-site" }))
      .toEqual({ status: "incomparable", reason: "different-network" });
  });

  it("does not infer absences from a partly read or malformed group or compare duplicate identities", () => {
    const row = { kind: "profile", name: "Fixture" } as const;
    const before = timed(10, { coveredKinds: ["profile"], snapshot: { version: 1, items: [row] } });
    const empty = timed(20, { coveredKinds: [], snapshot: { version: 1, items: [] } });
    expect(compareRecoveryObservations(before, empty)).toEqual({
      status: "compared", changes: [], unavailableSettingIds: [expect.stringMatching(/^profile:/)],
    });
    const duplicate = { ...empty, snapshot: { version: 1 as const, items: [row, { ...row, name: "fixture" }] } };
    expect(compareRecoveryObservations(before, duplicate)).toEqual(compareRecoveryObservations(before, empty));

    const malformed = observeRecoverySnapshot({
      target: "fixture", devices: [],
      routing: { reservations: [{ id: "r1", deviceId: null, name: "", mac: "broken", ip: "192.0.2.1", forwards: 0 }], forwards: [], lan: null },
      profiles: [], capabilities: {}, completeReads: ["reservation", "profile", "schedule"],
    });
    expect(malformed).toEqual({ snapshot: { version: 1, items: [] }, coveredKinds: ["profile", "schedule"] });
  });

  it("keeps demo read coverage independent of write permission and bridge groups unavailable", async () => {
    const backend = createDemoBackend();
    const engine = createEngine({ backend: {
      ...backend,
      network: {
        ...backend.network,
        async permissions(id) {
          const permissions = await backend.network.permissions(id);
          return { ...permissions, can: { ...permissions.can, profiles: { read: true, create: false, update: false, delete: false } } };
        },
      },
    } });
    const observed = await ok(engine.execute<RecoveryObservation>("recovery.snapshot.observe", { networkId }));
    expect(observed.coveredKinds).toEqual(expect.arrayContaining(["profile", "schedule"]));
    const snapshot: RecoverySnapshot = { version: 1, items: [{ kind: "profile", name: "Read-only fixture" }] };
    const preview = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId, snapshot }));
    expect(preview.rows[0]?.status).toBe("unsupported");

    const bridged = await ok(engine.execute<RecoveryObservation>("recovery.snapshot.observe", { networkId: "6092118" }));
    expect(bridged.coveredKinds).toEqual([]);
  });

  it("observes a demo removal and verified selective restore through the engine", async () => {
    const engine = createEngine({ backend: createDemoBackend() });
    const observe = async (at: number) => timed(at, await ok(engine.execute<RecoveryObservation>(
      "recovery.snapshot.observe", { networkId },
    )));
    const item = { kind: "profile", name: "WAN drift fixture" } as const;
    await ok(engine.execute("profile.create", { networkId, name: item.name }));
    const before = await observe(10);
    expect(before.coveredKinds).toContain("profile");
    expect(before.snapshot.items).toContainEqual(item);
    const snapshot: RecoverySnapshot = { version: 1, items: [item] };

    await ok(engine.execute("profile.delete", { networkId, profile: item.name, confirm: true }));
    const removed = await observe(20);
    expect(compareRecoveryObservations(before, removed)).toMatchObject({
      status: "compared", changes: expect.arrayContaining([
        expect.objectContaining({ kind: "removed", settingId: expect.stringMatching(/^profile:/) }),
      ]),
    });

    const preview = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId, snapshot }));
    const row = preview.rows[0]!;
    expect(row.status).toBe("add");
    const applied = await ok(engine.execute<RestoreResult>("recovery.restore.apply", {
      networkId, snapshot, selected: [row.key], previewToken: preview.previewToken, confirm: true,
    }));
    expect(applied.rows).toMatchObject([{ key: row.key, status: "applied" }]);

    const restored = await observe(30);
    expect(restored.snapshot.items).toContainEqual(item);
    expect(compareRecoveryObservations(before, restored)).toEqual({
      status: "compared", changes: [], unavailableSettingIds: [],
    });
    expect(compareRecoveryObservations(removed, restored)).toMatchObject({
      status: "compared", changes: [expect.objectContaining({ kind: "added", settingId: expect.stringMatching(/^profile:/) })],
    });
  });
});

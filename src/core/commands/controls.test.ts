import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeEero } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createDemoBackend } from "../demo";
import { createEeroBackend } from "../eero/backend";
import { createEngine } from "../engine";
import type { ExecuteResult } from "../errors";
import type { Device, GuestNetwork, Profile } from "../model";
import type { RecoverySnapshot, RestorePreview, RestoreResult } from "../recovery";
import { TimerService } from "../timers/service";
import type { WakeTransport } from "../wake";
import type { TimerState } from "./timer";

const MAPLE = "4821907";
const LAKE = "5130264";
const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function settingsPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "eero-controls-test-"));
  paths.push(dir);
  return join(dir, "timers.json");
}

async function ok<T>(outcome: Promise<ExecuteResult<T>>): Promise<T> {
  const result = await outcome;
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.result;
}

function fakeSecrets(initial: string): SecretStore {
  let token = initial;
  return {
    load: async () => token,
    save: async (next) => { token = next; return "memory"; },
    clear: async () => { token = ""; },
    storage: async () => "memory",
  };
}

describe("desktop timer commands", () => {
  it("validates and confirms all starts and resolves profile/device resumes at their own expiry", async () => {
    let time = Date.parse("2026-11-12T22:41:00Z");
    const now = () => time;
    const engine = createEngine({ backend: createDemoBackend({ clock: now }), clock: now, timers: new TimerService({ path: await settingsPath(), clock: { now } }) });
    const device = "Office iMac";
    const profile = "Jamie";
    await expect(engine.execute("device.pause_for", { networkId: MAPLE, device, minutes: 0, confirm: true })).resolves.toMatchObject({ ok: false, error: { code: "bad_params" } });
    await expect(engine.execute("device.pause_for", { networkId: MAPLE, device, minutes: 1 })).resolves.toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    await expect(engine.execute("profile.pause_for", { networkId: MAPLE, profile, minutes: 2 })).resolves.toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    await expect(engine.execute("guest.shutoff.schedule", { networkId: MAPLE, minutes: 1 })).resolves.toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    const deviceTimer = await ok(engine.execute<TimerState>("device.pause_for", { networkId: MAPLE, device, minutes: 1, confirm: true }));
    const profileTimer = await ok(engine.execute<TimerState>("profile.pause_for", { networkId: MAPLE, profile, minutes: 2, confirm: true }));
    expect(deviceTimer.phase).toBe("armed");
    expect(profileTimer.phase).toBe("armed");

    time += 60_000;
    await engine.processTimers?.();
    expect(await ok(engine.execute<Device>("device.get", { networkId: MAPLE, device }, { fresh: true }))).toMatchObject({ paused: false });
    expect(await ok(engine.execute<Profile>("profile.get", { networkId: MAPLE, profile }, { fresh: true }))).toMatchObject({ paused: true });
    time += 60_000;
    await engine.processTimers?.();
    expect(await ok(engine.execute<Profile>("profile.get", { networkId: MAPLE, profile }, { fresh: true }))).toMatchObject({ paused: false });
  });

  it("honors Keep Wi-Fi on and treats an explicit turn-on as an override", async () => {
    let time = Date.parse("2026-11-12T22:41:00Z");
    const now = () => time;
    const backend = createDemoBackend({ clock: now });
    const engine = createEngine({ backend, clock: now, timers: new TimerService({ path: await settingsPath(), clock: { now } }) });
    const first = await ok(engine.execute<TimerState>("guest.shutoff.schedule", { networkId: MAPLE, minutes: 1, confirm: true }));
    await ok(engine.execute("timer.cancel", { networkId: MAPLE, target: { kind: "guest" }, timer: first.id }));
    const second = await ok(engine.execute<TimerState>("guest.shutoff.schedule", { networkId: MAPLE, minutes: 1, confirm: true }));
    expect(second.id).not.toBe(first.id);
    await expect(engine.execute("timer.cancel", { networkId: MAPLE, target: { kind: "guest" }, timer: first.id })).resolves.toMatchObject({ ok: false });
    await ok(engine.execute("guest.enable", { networkId: MAPLE }));
    time += 60_000;
    await engine.processTimers?.();
    expect(await ok(engine.execute<GuestNetwork>("guest.get", { networkId: MAPLE }))).toMatchObject({ enabled: true });
    const records = await ok(engine.execute<TimerState[]>("timer.list", { networkId: MAPLE }));
    expect(records.map((record) => record.phase)).toEqual(["cancelled", "overridden"]);
  });

  it("loads a persisted guest timer after restart and verifies the fake API state", async () => {
    let time = Date.parse("2026-11-12T22:41:00Z");
    const now = () => time;
    const path = await settingsPath();
    const fake = createFakeEero();
    try {
      const secrets = fakeSecrets(fake.signIn());
      const desktop = () => createEngine({
        backend: createEeroBackend({ origin: fake.origin, fetch: fake.fetch, secrets }),
        clock: now, timers: new TimerService({ path, clock: { now } }),
      });
      const timer = await ok(desktop().execute<TimerState>("guest.shutoff.schedule", { networkId: "100001", minutes: 1, confirm: true }));
      expect(timer).toMatchObject({ phase: "armed", verification: "matched" });
      time += 61_000;
      const restarted = desktop();
      await restarted.processTimers?.();
      await restarted.processTimers?.();
      const [record] = await ok(restarted.execute<TimerState[]>("timer.list", { networkId: "100001" }));
      expect(record).toMatchObject({ phase: "completed", verification: "matched" });
      const writes = fake.log.filter(({ method }) => method !== "GET");
      expect(writes).toHaveLength(1);
      expect(writes[0]?.path).toContain("/100001/guestnetwork");
      expect(await ok(restarted.execute<GuestNetwork>("guest.get", { networkId: "100001" }, { fresh: true }))).toMatchObject({ enabled: false });
    } finally {
      await fake.close();
    }
  });
});

describe("wake commands", () => {
  it("sends once only after the selected device and site have been confirmed", async () => {
    const transport: WakeTransport = {
      resolveRoute: vi.fn(async () => ({ sourceIp: "192.168.4.20", broadcastIp: "192.168.7.255", interfaceName: "demo" })),
      send: vi.fn(async () => undefined),
    };
    const engine = createEngine({ backend: createDemoBackend({ scenario: "wake_ready" }), host: { actions: { wake: transport } } });
    const params = { networkId: MAPLE, device: "004d55e0ce01" };
    await ok(engine.execute("network.select", { network: MAPLE }));
    expect(await ok(engine.execute("device.wake.status", params))).toEqual({ eligible: true });
    await expect(engine.execute("device.wake", params)).resolves.toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    await expect(engine.execute("device.wake", { ...params, ip: "192.168.4.33", confirm: true })).resolves.toMatchObject({ ok: false, error: { code: "bad_params" } });
    await ok(engine.execute("network.select", { network: LAKE }));
    await expect(engine.execute("device.wake", { ...params, confirm: true })).resolves.toMatchObject({ ok: false });
    expect(transport.send).not.toHaveBeenCalled();
    await ok(engine.execute("network.select", { network: MAPLE }));
    expect(await ok(engine.execute("device.wake", { ...params, confirm: true }))).toMatchObject({ status: "sent", onlineConfirmed: false });
    expect(transport.send).toHaveBeenCalledExactlyOnceWith(
      { sourceIp: "192.168.4.20", broadcastIp: "192.168.7.255", interfaceName: "demo" },
      "004d55e0ce01",
    );
  });
});

describe("recovery commands", () => {
  it("exports without passwords and selectively restores an explicitly confirmed preview", async () => {
    const engine = createEngine({ backend: createDemoBackend() });
    const exported = await ok(engine.execute<RecoverySnapshot>("recovery.snapshot.export", { networkId: MAPLE, includeHistory: true }));
    expect(exported.items.some((row) => row.kind === "history")).toBe(true);
    expect(JSON.stringify(exported)).not.toMatch(/lemon-harbor-42|password|token/i);
    const snapshot = { version: 1, items: [
      { kind: "profile", name: "Visiting Family" },
      { kind: "profile", name: "Unselected Sample" },
    ] };
    const preview = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId: MAPLE, snapshot }));
    expect(preview.rows.map(({ status }) => status)).toEqual(["add", "add"]);
    const selected = [preview.rows[0]!.key];
    const params = { networkId: MAPLE, snapshot, selected, previewToken: preview.previewToken };
    await expect(engine.execute("recovery.restore.apply", params)).resolves.toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    expect(await ok(engine.execute<RestoreResult>("recovery.restore.apply", { ...params, confirm: true }))).toMatchObject({ rows: [{ key: selected[0], status: "applied" }] });
    const rechecked = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId: MAPLE, snapshot }));
    expect(rechecked.rows.map(({ status }) => status)).toEqual(["present", "add"]);
  });

  it("adds a named profile through the fake eero API and verifies it by reading back", async () => {
    const fake = createFakeEero();
    try {
      const engine = createEngine({ backend: createEeroBackend({ origin: fake.origin, fetch: fake.fetch, secrets: fakeSecrets(fake.signIn()) }) });
      const networkId = "100001";
      const snapshot = { version: 1, items: [{ kind: "profile", name: "Guest Media" }] };
      const preview = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId, snapshot }));
      expect(preview.rows[0]?.status).toBe("add");
      const selected = [preview.rows[0]!.key];
      const params = { networkId, snapshot, selected, previewToken: preview.previewToken, confirm: true };
      expect(await ok(engine.execute<RestoreResult>("recovery.restore.apply", params))).toMatchObject({ rows: [{ key: selected[0], status: "applied" }] });

      const writes = fake.log.filter(({ method }) => method !== "GET");
      expect(writes.map(({ method, path }) => [method, path])).toEqual([["POST", "/2.2/networks/100001/profiles"]]);
      const write = fake.log.indexOf(writes[0]!);
      expect(fake.log.slice(write + 1)).toContainEqual(expect.objectContaining({ method: "GET", path: "/2.2/networks/100001/profiles" }));
      await expect(engine.execute("recovery.restore.apply", params)).resolves.toMatchObject({ ok: false, error: { code: "bad_params" } });
      expect(fake.log.filter(({ method }) => method === "POST")).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });

  it("restores selected demo domain entries only when Plus capability permits it", async () => {
    const engine = createEngine({ backend: createDemoBackend() });
    const snapshot = { version: 1, items: [
      { kind: "domain_entry", profileName: "Jamie", list: "allow", domain: "reading.example" },
      { kind: "domain_entry", profileName: "Jamie", list: "block", domain: "unselected.example" },
    ] };
    const preview = await ok(engine.execute<RestorePreview>("recovery.restore.preview", { networkId: MAPLE, snapshot }));
    expect(preview.rows.map((row) => row.status)).toEqual(["add", "add"]);
    const selected = [preview.rows[0]!.key];
    expect(await ok(engine.execute<RestoreResult>("recovery.restore.apply", {
      networkId: MAPLE, snapshot, selected, previewToken: preview.previewToken, confirm: true,
    }))).toMatchObject({ rows: [{ key: selected[0], status: "applied" }] });
    const exported = await ok(engine.execute<RecoverySnapshot>("recovery.snapshot.export", { networkId: MAPLE }));
    expect(exported.items).toContainEqual(snapshot.items[0]);
    expect(exported.items).not.toContainEqual(snapshot.items[1]);

    const free = await ok(engine.execute<RestorePreview>("recovery.restore.preview", {
      networkId: LAKE, snapshot: { ...snapshot, items: [{ ...snapshot.items[0], profileName: "Unverified" }] },
    }));
    expect(free.rows[0]?.status).toBe("unsupported");
  });

});

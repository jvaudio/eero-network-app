import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TimerOverride, TimerService, type TimerAdapter, type TimerScope, type TimerTarget,
} from "./service";

const site: TimerScope = { ownerId: "demo:alice", networkId: "site-a" };
const otherSite: TimerScope = { ...site, networkId: "site-b" };
const otherOwner: TimerScope = { ...site, ownerId: "demo:bob" };
const guest: TimerTarget = { kind: "guest" };
const device: TimerTarget = { kind: "device", id: "1" };
const profile: TimerTarget = { kind: "profile", id: "1" };

describe("durable timers", () => {
  let directory: string;
  let path: string;
  let now: number;
  let timers: TimerService;
  let state: Map<string, boolean>;

  const open = () => new TimerService({ path, clock: { now: () => now }, retryMs: 10, maxAttempts: 2 });
  const key = (scope: TimerScope, target: TimerTarget) => JSON.stringify([scope, target]);
  const get = (scope: TimerScope, target: TimerTarget) => state.get(key(scope, target)) ?? false;
  const set = (scope: TimerScope, target: TimerTarget, value: boolean) => void state.set(key(scope, target), value);
  const makeAdapter = () => ({
    read: vi.fn<TimerAdapter["read"]>(async (scope, target) => get(scope, target)),
    write: vi.fn<TimerAdapter["write"]>(async (scope, target, value) => set(scope, target, value)),
  });
  let adapter: ReturnType<typeof makeAdapter>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "mesh-timers-"));
    path = join(directory, "timers.json");
    now = 100;
    timers = open();
    state = new Map();
    adapter = makeAdapter();
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("persists a scoped intent before pausing and resumes after sleep and restart", async () => {
    adapter.write.mockImplementationOnce(async (scope, target, value) => {
      const saved = JSON.parse(await readFile(path, "utf8"));
      expect(saved).toMatchObject({
        version: 1,
        timers: [{ scope: site, target: device, phase: "starting", attempts: { start: 1, finish: 0 } }],
      });
      set(scope, target, value);
    });
    expect(await timers.start(site, device, 200, adapter)).toMatchObject({ phase: "armed" });
    now = 10_000;
    const restarted = open();
    await restarted.process(site, adapter);
    expect(get(site, device)).toBe(false);
    expect(await restarted.list(site, device)).toMatchObject([{ phase: "completed", verification: "matched" }]);
    expect(adapter.write.mock.calls).toEqual([[site, device, true], [site, device, false]]);
  });

  it("waits through offline cutoff and shuts off the armed guest site after recovery", async () => {
    set(site, guest, true);
    await timers.start(site, guest, 200, adapter);
    now = 200;
    adapter.read.mockRejectedValueOnce(new Error("offline"));
    await open().process(site, adapter);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "armed", verification: "unavailable" });
    expect(adapter.write).not.toHaveBeenCalled();
    now = 210;
    await open().process(site, adapter);
    expect(adapter.write.mock.calls).toEqual([[site, guest, false]]);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "completed" });
  });

  it("detects an external resume before expiry and leaves later pauses alone", async () => {
    await timers.start(site, profile, 200, adapter);
    set(site, profile, false);
    await timers.process(site, adapter);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "overridden" });
    set(site, profile, true);
    now = 300;
    await timers.process(site, adapter);
    expect(get(site, profile)).toBe(true);
    expect(adapter.write.mock.calls).toEqual([[site, profile, true]]);
  });

  it("allows a positive override signal from the adapter despite unchanged boolean state", async () => {
    await timers.start(site, profile, 200, adapter);
    now = 201;
    adapter.read.mockRejectedValueOnce(new TimerOverride("Active provider schedule"));
    await timers.process(site, adapter);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "overridden" });
    expect(adapter.write).toHaveBeenCalledTimes(1);
  });

  it("keeps a mismatch eligible for recovery and bounds attempted writes", async () => {
    adapter.write.mockResolvedValue(undefined);
    expect(await timers.start(site, device, 500, adapter)).toMatchObject({
      phase: "starting", verification: "mismatch", attempts: { start: 1 },
    });
    now = 110;
    await timers.process(site, adapter);
    now = 120;
    await timers.process(site, adapter);
    expect((await timers.list(site))[0]).toMatchObject({
      phase: "unverified", verification: "mismatch", attempts: { start: 2 },
    });
    expect(adapter.write).toHaveBeenCalledTimes(2);
  });

  it("reads after a lost acknowledgement and skips duplicate delivery after verification outage", async () => {
    await timers.start(site, device, 200, adapter);
    adapter.write.mockImplementationOnce(async (scope, target, value) => {
      set(scope, target, value);
      adapter.read.mockRejectedValueOnce(new Error("read-back offline"));
      throw new Error("write response lost");
    });
    now = 200;
    await timers.process(site, adapter);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "finishing", verification: "unavailable" });
    now = 210;
    await Promise.all([open().process(site, adapter), open().process(site, adapter)]);
    expect(adapter.write.mock.calls).toEqual([[site, device, true], [site, device, false]]);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "completed", verification: "matched" });
  });

  it("does not replay a pending pause after cutoff", async () => {
    adapter.write.mockRejectedValueOnce(new Error("offline before delivery"));
    await timers.start(site, device, 200, adapter);
    now = 300;
    await open().process(site, adapter);
    expect(adapter.write.mock.calls).toEqual([[site, device, true]]);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "completed", verification: "matched" });
  });

  it("rescinds a delivered pause after restart even when its acknowledgement and read-back were lost", async () => {
    adapter.write.mockImplementationOnce(async (scope, target, value) => {
      set(scope, target, value);
      adapter.read.mockRejectedValueOnce(new Error("read-back unavailable"));
      throw new Error("write response lost");
    });
    expect(await timers.start(site, device, 200, adapter)).toMatchObject({
      phase: "starting", verification: "unavailable",
    });
    now = 201;
    const restarted = open();
    adapter.read.mockRejectedValueOnce(new Error("signed out"));
    await restarted.process(site, adapter);
    expect(adapter.write.mock.calls).toEqual([[site, device, true]]);
    now = 211;
    await restarted.process(site, adapter);
    expect(adapter.write.mock.calls).toEqual([[site, device, true], [site, device, false]]);
    expect(await restarted.hasPending()).toBe(false);
  });

  it("scopes equal target IDs by type, account and network", async () => {
    await timers.start(site, device, 200, adapter);
    await timers.start(site, profile, 400, adapter);
    await timers.start(otherSite, device, 200, adapter);
    await timers.start(otherOwner, device, 200, adapter);
    expect(await timers.pendingScopes(site.ownerId)).toEqual([site, otherSite]);
    now = 250;
    await timers.process(site, adapter);
    expect(adapter.write.mock.calls.slice(4)).toEqual([[site, device, false]]);
    expect(get(site, profile)).toBe(true);
    expect(get(otherSite, device)).toBe(true);
    expect(get(otherOwner, device)).toBe(true);
  });

  it("serializes concurrent starts and rejects stale cancellation IDs", async () => {
    set(site, guest, true);
    const starts = await Promise.allSettled([
      timers.start(site, guest, 200, adapter),
      open().start(site, guest, 220, adapter),
    ]);
    expect(starts[1]).toMatchObject({ status: "rejected", reason: { code: "active_timer" } });
    if (starts[0]?.status !== "fulfilled") throw new Error("Expected the first timer to start");
    const previous = starts[0].value;
    expect(await timers.cancel(site, guest, previous.id)).toBe(true);
    const replacement = await timers.start(site, guest, 230, adapter);
    expect(await timers.cancel(site, guest, previous.id)).toBe(false);
    now = 231;
    await timers.process(site, adapter);
    expect((await timers.list(site)).find((timer) => timer.id === replacement.id)?.phase).toBe("completed");
  });

  it("retains bounded terminal history per target", async () => {
    set(site, guest, true);
    expect(await timers.hasPending()).toBe(false);
    for (let attempt = 0; attempt < 8; attempt++) {
      const active = await timers.start(site, guest, 200, adapter);
      await timers.cancel(site, guest, active.id);
    }
    const current = await timers.start(site, guest, 220, adapter);
    const history = await timers.list(site, guest);
    expect(history).toHaveLength(6);
    expect(history.at(-1)?.id).toBe(current.id);
    expect(await timers.hasPending()).toBe(true);
  });

  it("serializes explicit writes with cutoff processing without undoing a local override", async () => {
    set(site, guest, true);
    await timers.start(site, guest, 200, adapter);
    now = 201;
    await Promise.all([
      timers.override(site, guest, () => adapter.write(site, guest, true)),
      open().process(site, adapter),
    ]);
    expect(adapter.write.mock.calls).toEqual([[site, guest, true]]);
    expect((await timers.list(site))[0]).toMatchObject({ phase: "overridden" });
  });

  it("does not claim an existing pause or arm disabled guest Wi-Fi", async () => {
    set(site, device, true);
    await expect(timers.start(site, device, 200, adapter)).rejects.toMatchObject({ code: "already_paused" });
    await expect(timers.start(site, guest, 200, adapter)).rejects.toMatchObject({ code: "guest_disabled" });
    expect(await timers.list(site)).toEqual([]);
    expect(adapter.write).not.toHaveBeenCalled();
  });

  it("fails closed on an unsupported store version", async () => {
    const contents = JSON.stringify({ version: 2, timers: [] });
    await writeFile(path, contents);
    await expect(timers.process(site, adapter)).rejects.toMatchObject({ code: "invalid_store" });
    expect(adapter.read).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe(contents);
  });
});

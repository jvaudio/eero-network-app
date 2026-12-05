import { describe, expect, it, vi } from "vitest";
import { SPEEDTEST_GIVE_UP_MS, SPEEDTEST_RESULT_MS } from "../commands/internet";
import { createDemoBackend, DEMO_SETTINGS } from "../demo";
import { createEngine, memorySettings, type Engine, type ExecuteOptions } from "../engine";
import type { ExecuteResult } from "../errors";
import type { SpeedHistory, SpeedTest, SpeedTestRun } from "../model";
import { createSpeedScheduler, speedSettings } from "./speed";
import type { MonitoringData, MonitoringPartition, MonitoringStore } from "./types";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;
const NETWORK = "test-net";
const iso = (at: number) => new Date(at).toISOString();
const result = (at: number): SpeedTest => ({ at: iso(at), downMbps: 60, upMbps: 125, rating: "poor" });

function setup(prefs: MonitoringData = {}) {
  let now = NOW;
  let state: MonitoringPartition = {
    preferences: { enabled: true, speedIntervalHours: 1, speedNextAt: NOW, ...prefs },
    observations: [],
  };
  const store: MonitoringStore = {
    async read() {
      return structuredClone(state);
    },
    async update(_id, mutate) {
      const next = structuredClone(state);
      mutate(next);
      state = next;
      return structuredClone(state);
    },
    async clearHistory() {
      state.observations = [];
      state.preferences.historyRevision = 1;
    },
  };
  const start = vi.fn(async () => ({
    ok: true as const,
    result: { networkId: NETWORK, startedAt: iso(now), resultAt: iso(now + SPEEDTEST_RESULT_MS) },
  }));
  const historyState: SpeedHistory = { tests: [], avg7d: { downMbps: null, upMbps: null }, running: null };
  const history = vi.fn(async () => ({ ok: true as const, result: structuredClone(historyState) }));
  const execute = vi.fn((command: string, _params?: unknown, _options?: ExecuteOptions): Promise<ExecuteResult<SpeedHistory | SpeedTestRun>> =>
    command === "speedtest.run" ? start() : history());
  const engine = { backend: { kind: "demo" }, execute } as unknown as Engine;
  const recreate = () => createSpeedScheduler({ engine, store: { ...store }, now: () => now });
  const scheduler = createSpeedScheduler({ engine, store, now: () => now });
  return {
    store, start, history, historyState, execute, recreate, scheduler,
    run: () => scheduler.run(NETWORK),
    advance: (ms: number) => { now += ms; },
    state: () => state,
    now: () => now,
  };
}

describe("scheduled speed tests", () => {
  it("exposes valid settings and requires collection and speed-test opt-in", async () => {
    expect(speedSettings({ speedIntervalHours: 0, speedNextAt: NOW })).toEqual({ intervalHours: null, nextAt: null });
    expect(speedSettings({ speedIntervalHours: 168, speedNextAt: NOW })).toEqual({ intervalHours: 168, nextAt: NOW });
    const disabled: MonitoringData[] = [{ enabled: false }, { speedIntervalHours: null }, { speedNextAt: NOW + 1 }];
    for (const prefs of disabled) {
      const f = setup(prefs);
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
    }
  });

  it("consumes the newest due slot before dispatch and makes no catch-up burst", async () => {
    const f = setup({ speedNextAt: NOW - 5 * HOUR });
    f.start.mockImplementationOnce(async () => {
      expect(f.state().preferences.speedNextAt).toBe(NOW + HOUR);
      expect(f.state().preferences.speedPending).toMatchObject({ slot: NOW, accepted: null });
      return { ok: true, result: { networkId: NETWORK, startedAt: iso(NOW), resultAt: iso(NOW + SPEEDTEST_RESULT_MS) } };
    });
    await Promise.all([f.run(), f.run()]);
    await f.run();
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.execute.mock.calls).toEqual([
      ["speedtest.history", { networkId: NETWORK, range: "week" }, { fresh: true }],
      ["speedtest.run", { networkId: NETWORK }],
    ]);
  });

  it("skips a manual test and a rate-limited slot without retrying either", async () => {
    const manual = setup();
    manual.historyState.running = { networkId: NETWORK, startedAt: iso(NOW - 500), resultAt: iso(NOW + 59_500) };
    await manual.run();
    expect(manual.start).not.toHaveBeenCalled();
    expect(manual.state().observations[0]?.data).toMatchObject({ outcome: "skipped", reason: "test-already-running" });

    const limited = setup();
    limited.execute.mockImplementationOnce(() => limited.history()).mockResolvedValueOnce({
      ok: false, error: { code: "rate_limited", message: "Synthetic command contention" },
    });
    await limited.run();
    await limited.run();
    expect(limited.execute).toHaveBeenCalledTimes(2);
    expect(limited.state().observations[0]?.data).toMatchObject({ outcome: "skipped", reason: "rate_limited" });
  });

  it("marks an interrupted dispatch uncertain across restart and never resends it", async () => {
    const f = setup();
    f.start.mockRejectedValueOnce(new Error("Synthetic loss of process"));
    await expect(f.run()).rejects.toThrow("Synthetic loss");
    await f.recreate().run(NETWORK);
    await f.run();
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.state().observations[0]).toMatchObject({
      id: `speed-run:${NOW}`, data: { outcome: "uncertain", reason: "interrupted-start" },
    });
  });

  it("recovers accepted state across restart and records one slow result with existing rating", async () => {
    const f = setup();
    f.historyState.tests = [result(NOW - 5_000)];
    await f.run();
    f.advance(SPEEDTEST_RESULT_MS - 1);
    const restarted = f.recreate();
    await restarted.run(NETWORK);
    expect(f.history).toHaveBeenCalledTimes(1);
    f.advance(1);
    await restarted.run(NETWORK);
    expect(f.state().observations).toEqual([]);

    const observedAt = NOW + 110_000;
    f.advance(60_000);
    f.historyState.tests.unshift(result(observedAt));
    await restarted.run(NETWORK);
    await f.run();
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.state().observations).toEqual([{
      id: `speed:${NOW}`, kind: "speed", observedAt, collectedAt: NOW + 120_000,
      source: { kind: "demo" }, freshness: { state: "historical" },
      data: { scheduled: true, downMbps: 60, upMbps: 125, rating: "poor" },
    }]);
  });

  it("uses the real demo commands and leaves the manual history available", async () => {
    const f = setup();
    const networkId = "4821907";
    const engine = createEngine({
      backend: createDemoBackend({ clock: f.now }),
      clock: f.now,
      settings: memorySettings(DEMO_SETTINGS),
    });
    const scheduler = createSpeedScheduler({ engine, store: f.store, now: f.now });
    await scheduler.run(networkId);
    const manualHistory = await engine.execute<SpeedHistory>("speedtest.history", { networkId });
    expect(manualHistory.ok && manualHistory.result.tests[0]?.at).toBe(iso(NOW));
    f.advance(SPEEDTEST_RESULT_MS);
    await scheduler.run(networkId);
    expect(f.state().observations[0]).toMatchObject({
      kind: "speed", source: { kind: "demo" }, data: { scheduled: true, rating: expect.any(String) },
    });
    expect(await engine.execute("speedtest.run", { networkId })).toMatchObject({ ok: true });
  });

  it("protects against settings changes during preflight and while a result is fetched", async () => {
    for (const afterDispatch of [false, true]) {
      const f = setup();
      if (afterDispatch) {
        await f.run();
        f.advance(SPEEDTEST_RESULT_MS);
      }
      f.history.mockImplementationOnce(async () => {
        await f.store.update(NETWORK, ({ preferences }) => {
          preferences.speedRevision = 1;
        });
        return { ok: true, result: { ...f.historyState, tests: [result(NOW + 20_000)] } };
      });
      await f.run();
      expect(f.start).toHaveBeenCalledTimes(afterDispatch ? 1 : 0);
      expect(f.state().observations[0]?.data).toMatchObject({ outcome: "cancelled", reason: "schedule-changed" });
    }
  });

  it("discards an accepted result when local history has since been cleared", async () => {
    const f = setup();
    await f.run();
    await f.store.clearHistory(NETWORK);
    f.advance(SPEEDTEST_RESULT_MS);
    f.historyState.tests = [result(NOW + 20_000)];
    await f.run();
    expect(f.state().observations).toEqual([]);
    expect(f.state().preferences.speedPending).toBeUndefined();
    expect(f.start).toHaveBeenCalledTimes(1);
  });

  it("records timeout and ambiguous history while preserving the next slot", async () => {
    for (const ambiguous of [false, true]) {
      const f = setup();
      await f.run();
      f.advance(SPEEDTEST_GIVE_UP_MS);
      f.historyState.tests = ambiguous ? [result(NOW + 100_000), result(NOW + 90_000)] : [result(NOW - 100_000)];
      await f.run();
      expect(f.state().observations[0]?.data).toMatchObject(ambiguous
        ? { outcome: "uncertain", reason: "ambiguous-history" }
        : { outcome: "timed-out", reason: "no-correlated-result" });
      expect(f.state().preferences.speedNextAt).toBe(NOW + HOUR);
    }
  });
});

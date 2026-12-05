import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMonitoringCollector } from "./collector";
import type { MonitoringObservation, MonitoringPartition, MonitoringStore } from "./types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

function fixtureStore(): MonitoringStore {
  const partitions = new Map<string, MonitoringPartition>();
  const read = async (networkId: string) => structuredClone(partitions.get(networkId) ?? { observations: [], preferences: {} });
  const update: MonitoringStore["update"] = async (networkId, mutate) => {
    const partition = await read(networkId);
    mutate(partition);
    partitions.set(networkId, partition);
    return structuredClone(partition);
  };
  return {
    read,
    update,
    clearHistory: async networkId => {
      await update(networkId, partition => {
        partition.observations = [];
        delete partition.preferences.collectorCoverage;
        partition.preferences.historyRevision = Number(partition.preferences.historyRevision ?? 0) + 1;
      });
    },
  };
}

async function setEnabled(store: MonitoringStore, id: string, enabled = true) {
  await store.update(id, partition => {
    partition.preferences.enabled = enabled;
    partition.preferences.enablementRevision = Number(partition.preferences.enablementRevision ?? 0) + 1;
  });
}

function observation(networkId: string, at: number): MonitoringObservation {
  return {
    id: `${networkId}:${at}`, kind: "network", collectedAt: at, observedAt: at,
    source: { kind: "fake" }, freshness: { state: "current", expiresAt: at + 100 }, data: {},
  };
}

async function gaps(store: MonitoringStore, networkId = "one") {
  return (await store.read(networkId)).observations.filter(record => record.kind === "gap").map(record => record.data);
}

function fixture() {
  const store = fixtureStore();
  const listNetworks = vi.fn(async () => ["one", "two", "one"]);
  const collect = vi.fn(async (networkId: string, at: number) => [observation(networkId, at)]);
  const onError = vi.fn();
  const afterCollect = vi.fn(async (_networkId: string) => {});
  const options = {
    store,
    clock: { now: Date.now.bind(Date), setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay), clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer) },
    intervalMs: 100,
    listNetworks,
    collect,
    onError,
    afterCollect,
  };
  return { store, listNetworks, collect, onError, afterCollect, makeCollector: () => createMonitoringCollector(options) };
}

describe("monitoring collector", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it("starts one timer, deduplicates membership and isolates enabled networks", async () => {
    const { store, collect, makeCollector } = fixture();
    await setEnabled(store, "one");
    const collector = makeCollector();

    collector.start();
    collector.start();
    await collector.runOnce();
    await vi.advanceTimersByTimeAsync(100);

    expect(collect.mock.calls.map(([networkId, at]) => [networkId, at])).toEqual([["one", 0], ["one", 100]]);
    expect(await store.read("two")).toEqual({ observations: [], preferences: {} });
    await collector.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it("coalesces callers and waits for a slow poll without catch-up bursts", async () => {
    const { store, collect, makeCollector } = fixture();
    await setEnabled(store, "one");
    await setEnabled(store, "two");
    const entered = deferred<void>();
    const release = deferred<MonitoringObservation[]>();
    collect.mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const collector = makeCollector();

    collector.start();
    const tick = collector.runOnce();
    expect(collector.runOnce()).toBe(tick);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(collect.mock.calls.map(([networkId, at]) => [networkId, at])).toEqual([["one", 0]]);
    release.resolve([observation("one", 0)]);
    await tick;
    expect(collect.mock.calls.map(([networkId, at]) => [networkId, at])).toEqual([["one", 0], ["two", 1_000]]);
    await vi.advanceTimersByTimeAsync(100);
    expect(collect.mock.calls.slice(2).map(([networkId, at]) => [networkId, at])).toEqual([["one", 1_100], ["two", 1_100]]);
    expect(await gaps(store)).toEqual([{ from: 0, to: 1_100, reason: "collector-delay" }]);
    expect(await gaps(store, "two")).toEqual([]);
    await collector.stop();
  });

  it("persists distinct sleep, clean shutdown and unclean restart gaps", async () => {
    const { store, makeCollector } = fixture();
    await setEnabled(store, "one");
    const collector = makeCollector();
    collector.start();
    await collector.runOnce();
    await collector.suspend();
    await vi.advanceTimersByTimeAsync(500);
    collector.resume();
    await collector.runOnce();
    expect(await gaps(store)).toEqual([{ from: 0, to: 500, reason: "sleep" }]);
    await collector.stop();
    await vi.advanceTimersByTimeAsync(500);
    await makeCollector().runOnce();
    await vi.advanceTimersByTimeAsync(500);
    await makeCollector().runOnce();
    expect(await gaps(store)).toEqual([
      { from: 0, to: 500, reason: "sleep" },
      { from: 500, to: 1_000, reason: "shutdown" },
      { from: 1_000, to: 1_500, reason: "restart" },
    ]);
  });

  it("contains source errors and reports gaps through recovery", async () => {
    const { store, collect, onError, makeCollector } = fixture();
    await setEnabled(store, "one");
    await setEnabled(store, "two");

    const collector = makeCollector();
    collector.start();
    await collector.runOnce();
    collect.mockRejectedValueOnce(new Error("Synthetic source failure"));
    await vi.advanceTimersByTimeAsync(100);
    expect(await gaps(store)).toEqual([{ from: 0, to: 100, reason: "source-unavailable" }]);
    expect((await store.read("two")).observations.map(record => record.id)).toEqual(["two:0", "two:100"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(await gaps(store)).toEqual([
      { from: 0, to: 100, reason: "source-unavailable" },
      { from: 100, to: 200, reason: "source-unavailable" },
    ]);
    expect(await gaps(store, "two")).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
    await collector.stop();
  });

  it("calls the host hook after persisting and isolates hook failures", async () => {
    const { store, makeCollector, afterCollect, onError } = fixture();
    await setEnabled(store, "one");
    await setEnabled(store, "two");
    const hookError = new Error("Synthetic hook failure");
    let observedIds: string[] = [];
    afterCollect.mockImplementationOnce(async networkId => {
      observedIds = (await store.read(networkId)).observations.map(record => record.id);
      throw hookError;
    });

    await makeCollector().runOnce();
    expect(observedIds).toEqual(["one:0"]);
    expect(afterCollect.mock.calls).toEqual([["one"], ["two"]]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(hookError);
    expect(await gaps(store)).toEqual([]);
  });

  it("waits for restored authorization before writing a membership gap", async () => {
    const { store, collect, listNetworks, makeCollector } = fixture();
    await setEnabled(store, "one");
    const collector = makeCollector();
    collector.start();
    await collector.runOnce();
    listNetworks.mockRejectedValueOnce(new Error("Synthetic membership failure"));
    await vi.advanceTimersByTimeAsync(100);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(await gaps(store)).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(await gaps(store)).toEqual([{ from: 0, to: 200, reason: "source-unavailable" }]);
    await collector.stop();
  });

  it.each(["suspend", "stop", "clear", "toggle"] as const)(
    "discards an in-flight observation on %s",
    async action => {
      const { store, collect, makeCollector, afterCollect } = fixture();
      await setEnabled(store, "one");
      const entered = deferred<void>();
      const release = deferred<MonitoringObservation[]>();
      collect.mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
      });
      const collector = makeCollector();
      const tick = collector.runOnce();
      await entered.promise;

      if (action === "clear") await store.clearHistory("one");
      else if (action === "toggle") {
        await setEnabled(store, "one", false);
        await setEnabled(store, "one");
      } else await collector[action]();
      release.resolve([observation("one", 0)]);
      await tick;
      expect((await store.read("one")).observations).toEqual([]);
      expect(afterCollect).not.toHaveBeenCalled();
    },
  );

  it("records a disable interval when both preference changes occur between polls", async () => {
    const { store, makeCollector } = fixture();
    await setEnabled(store, "one");
    const collector = makeCollector();
    collector.start();
    await collector.runOnce();
    await setEnabled(store, "one", false);
    await setEnabled(store, "one");
    await vi.advanceTimersByTimeAsync(100);
    expect(await gaps(store)).toEqual([{ from: 0, to: 100, reason: "disabled" }]);
    await collector.stop();
  });
});

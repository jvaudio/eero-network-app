/**
 * Polling (`pollQuery`, what `useQuery` runs with `poll`): readers of one
 * query share one timer at the shortest interval any of them asks for, and
 * the timer stops when the last reader goes (M5.R-fix9).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POLL } from "../../../core/poll";
import { NETWORK_TOPOLOGY_FEEDS } from "../features/network/useNetworkTopology";
import { pollQuery } from "./useCommand";

let calls: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  vi.stubGlobal("window", {
    mesh: {
      execute: async (id: string) => {
        calls.push(id);
        return { ok: true, result: calls.length };
      },
      commands: async () => [],
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Past one interval plus its 10 percent jitter. */
const after = (sec: number) => vi.advanceTimersByTimeAsync(sec * 1100 + 1);

describe("pollQuery", () => {
  it("polls a query shown by several readers once per interval", async () => {
    const offs = [pollQuery("poll.shared", undefined, 60), pollQuery("poll.shared", {}, 60), pollQuery("poll.shared", undefined, 60)];
    await after(60);
    expect(calls).toEqual(["poll.shared"]);
    await after(60);
    expect(calls).toEqual(["poll.shared", "poll.shared"]);
    offs.forEach((off) => off());
    await after(300);
    expect(calls).toHaveLength(2);
  });

  it("shares one timer per Network feed and batches usage on the slower interval", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const intervals = {
      network: POLL.network,
      eeros: POLL.eeros,
      devices: POLL.devices,
      profiles: POLL.profiles,
      usage: POLL.usage,
    };
    const names = Object.keys(NETWORK_TOPOLOGY_FEEDS) as (keyof typeof NETWORK_TOPOLOGY_FEEDS)[];
    const subscribe = () => names.map((name) => {
      const feed = NETWORK_TOPOLOGY_FEEDS[name];
      const scope = name === "network" ? undefined : { networkId: "demo-maple" };
      const params = "params" in feed ? { ...feed.params, ...scope } : scope;
      return pollQuery(feed.id, params, intervals[name]);
    });
    const readers = [...subscribe(), ...subscribe()];

    await vi.advanceTimersByTimeAsync(60_000);
    expect([...calls].sort()).toEqual(["device.list", "eero.list", "network.get", "profile.list"]);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(Object.fromEntries([...new Set(calls)].map((id) => [id, calls.filter((call) => call === id).length]))).toEqual({
      "device.list": 5,
      "eero.list": 5,
      "network.get": 5,
      "profile.list": 5,
      "usage.breakdown": 1,
    });
    readers.forEach((off) => off());
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls).toHaveLength(21);
  });

  it("runs at the shortest interval asked for, and keeps going while any reader polls", async () => {
    const slow = pollQuery("poll.mixed", undefined, 300);
    const fast = pollQuery("poll.mixed", undefined, 60);
    await after(60);
    expect(calls).toHaveLength(1);
    fast();
    // The slow reader keeps the query polling, at its own interval once the running timer fires.
    await after(60);
    expect(calls).toHaveLength(2);
    await after(60);
    expect(calls).toHaveLength(2);
    await after(300);
    expect(calls).toHaveLength(3);
    slow();
    slow();
    await after(600);
    expect(calls).toHaveLength(3);
  });

  it("keeps polling, every 5 minutes, while the window is hidden (tray mode), so desktop alerts still arrive", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden", addEventListener: () => {} });
    const off = pollQuery("poll.hidden", undefined, 60);
    await after(60);
    expect(calls).toEqual([]);
    await after(300);
    expect(calls).toEqual(["poll.hidden"]);
    await after(300);
    expect(calls).toEqual(["poll.hidden", "poll.hidden"]);
    off();
  });

  it("does not restart a running countdown when another reader mounts", async () => {
    const offs = [pollQuery("poll.remount", undefined, 60)];
    await vi.advanceTimersByTimeAsync(50_000);
    offs.push(pollQuery("poll.remount", undefined, 60));
    await vi.advanceTimersByTimeAsync(17_000);
    expect(calls).toEqual(["poll.remount"]);
    offs.forEach((off) => off());
  });
});

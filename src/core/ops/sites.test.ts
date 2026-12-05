import { afterEach, describe, expect, it, vi } from "vitest";
import { SiteHealthScheduler, type SiteHealthReading } from "./sites";

const alpha = { id: "alpha", name: "Office" };
const bravo = { id: "bravo", name: "Office" };

function reading(version: string): SiteHealthReading {
  return { health: "healthy", firmware: version, recentIncidents: [], problems: null };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { resolve, promise };
}

afterEach(() => vi.useRealTimers());

describe("SiteHealthScheduler", () => {
  it("bounds concurrent reads and shares active and queued work across overlapping polls", async () => {
    const first = deferred<SiteHealthReading>();
    const second = deferred<SiteHealthReading>();
    const third = deferred<SiteHealthReading>();
    const read = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const sites = new SiteHealthScheduler({ concurrency: 2, deadlineMs: 100, staleAfterMs: 100, read });
    sites.setAuthorizedSites([alpha, bravo, { id: "charlie", name: "Lab" }]);
    const one = sites.poll();
    const two = sites.poll();
    expect(read.mock.calls.map(([id]) => id)).toEqual(["alpha", "bravo"]);
    second.resolve(reading("2"));
    await vi.waitFor(() => expect(read.mock.calls.map(([id]) => id)).toEqual(["alpha", "bravo", "charlie"]));
    third.resolve(reading("3"));
    first.resolve(reading("1"));
    await Promise.all([one, two]);
    expect(sites.list().map(({ id, firmware }) => [id, firmware])).toEqual([
      ["alpha", "1"], ["bravo", "2"], ["charlie", "3"],
    ]);
  });

  it("isolates failures and deadlines, preserves last success and expires freshness independently", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const hung = deferred<SiteHealthReading>();
    const failing = { id: "failed", name: "Lab" };
    let pass = 0;
    let timedOut: AbortSignal | undefined;
    const read = vi.fn(async (id: string, signal: AbortSignal) => {
      if (id === alpha.id && pass > 0) {
        timedOut = signal;
        return hung.promise;
      }
      if (id === failing.id) throw new Error("Synthetic failure");
      return reading(id);
    });
    const sites = new SiteHealthScheduler({ concurrency: 1, deadlineMs: 30, staleAfterMs: 100, read });
    sites.setAuthorizedSites([alpha, bravo, failing]);
    expect(sites.get("bravo")).toMatchObject({ freshness: "pending", lastSuccessfulPoll: null, problems: null });
    await sites.poll();
    expect(sites.get("failed")).toMatchObject({ freshness: "unavailable", health: "unknown", lastSuccessfulPoll: null });

    pass++;
    const poll = sites.poll();
    await vi.advanceTimersByTimeAsync(30);
    await poll;
    expect(timedOut?.aborted).toBe(true);
    hung.resolve(reading("discarded"));
    await Promise.resolve();
    expect(sites.get("alpha")).toMatchObject({
      freshness: "stale", health: "unknown", lastSuccessfulPoll: 1000, firmware: "alpha",
    });
    expect(sites.get("bravo")).toMatchObject({
      freshness: "current", health: "healthy", lastSuccessfulPoll: 1030, firmware: "bravo",
    });
    vi.setSystemTime(1130);
    expect(sites.get("bravo")).toMatchObject({ freshness: "stale", health: "unknown" });
  });

  it("removes cached access immediately, skips revoked queued work and discards late data after regrant", async () => {
    const delayed = deferred<SiteHealthReading>();
    const read = vi.fn()
      .mockResolvedValueOnce(reading("previous"))
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(reading("regranted"));
    const sites = new SiteHealthScheduler({ concurrency: 1, deadlineMs: 100, staleAfterMs: 100, read });
    sites.setAuthorizedSites([alpha]);
    await sites.poll();
    expect(sites.get("alpha")?.firmware).toBe("previous");

    sites.setAuthorizedSites([alpha, bravo]);
    const oldPoll = sites.poll();
    sites.setAuthorizedSites([]);
    expect(sites.list()).toEqual([]);
    expect(sites.get("alpha")).toBeUndefined();
    expect((read.mock.calls[1]?.[1] as AbortSignal).aborted).toBe(true);

    sites.setAuthorizedSites([alpha]);
    expect(sites.get("alpha")).toMatchObject({ freshness: "pending", firmware: null, lastSuccessfulPoll: null });
    await Promise.all([oldPoll, sites.poll()]);
    delayed.resolve(reading("late"));
    await Promise.resolve();
    expect(sites.get("alpha")?.firmware).toBe("regranted");
    expect(read.mock.calls.map(([id]) => id)).toEqual(["alpha", "alpha", "alpha"]);
  });

  it("keeps duplicate site and device names scoped by ID and isolates cached objects from mutations", async () => {
    const sharedName = "Printer";
    const alphaProblem = { id: "alert", deviceId: "printer-a", label: sharedName };
    const bravoProblem = { id: "alert", deviceId: "printer-b", label: sharedName };
    const sites = new SiteHealthScheduler({
      concurrency: 2, deadlineMs: 100, staleAfterMs: 100,
      read: async (id) => ({ ...reading(id), problems: [id === alpha.id ? alphaProblem : bravoProblem] }),
    });
    sites.setAuthorizedSites([alpha, bravo]);
    await sites.poll();
    expect(sites.list().map(({ id, name }) => [id, name])).toEqual([["alpha", "Office"], ["bravo", "Office"]]);
    expect(sites.get("Office")).toBeUndefined();
    const response = sites.get("alpha");
    expect(response?.problems).toEqual([alphaProblem]);
    expect(sites.get("bravo")?.problems).toEqual([bravoProblem]);
    alphaProblem.label = "Source mutation";
    response!.problems![0]!.label = "Snapshot mutation";
    expect(sites.get("alpha")?.problems?.[0]?.label).toBe(sharedName);
    expect(sites.get("bravo")?.problems?.[0]?.label).toBe(sharedName);
  });
});

it("preserves the source poll time for cached readings", async () => {
  let now = 1_000;
  let observedAt = 700;
  const scheduler = new SiteHealthScheduler({
    concurrency: 2, deadlineMs: 10, staleAfterMs: 250, now: () => now,
    read: async () => ({
      health: "healthy", observedAt, firmware: "fixture", recentIncidents: [], problems: [],
    }),
  });
  scheduler.setAuthorizedSites([{ id: "site", name: "Synthetic site" }]);
  await scheduler.poll();
  expect(scheduler.get("site")).toMatchObject({ lastSuccessfulPoll: 700, freshness: "stale" });
  now = 1_050;
  observedAt = 1_040;
  await scheduler.poll();
  expect(scheduler.get("site")).toMatchObject({ lastSuccessfulPoll: 1_040, freshness: "current" });
  observedAt = 699;
  await scheduler.poll();
  expect(scheduler.get("site")).toMatchObject({ lastSuccessfulPoll: 1_040, freshness: "current" });
});

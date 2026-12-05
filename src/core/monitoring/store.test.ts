import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileMonitoringStore, memoryMonitoringStore } from "./store";
import type { MonitoringObservation, MonitoringStore } from "./types";

const DAY_MS = 86_400_000;
const ROOT_EPOCH = Date.UTC(2026, 0, 1);
const networkId = "../synthetic-network";
const otherNetworkId = "synthetic-network-secondary";

function record(id: string, at = ROOT_EPOCH): MonitoringObservation {
  return {
    id,
    kind: "presence",
    observedAt: at,
    collectedAt: at,
    source: { kind: "fake" },
    freshness: { state: "historical" },
    data: { connected: true },
  };
}

describe.each(["memory", "file"])("%s monitoring store", (kind) => {
  let root: string;
  let now: number;
  let store: MonitoringStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "mesh-monitoring-"));
    now = ROOT_EPOCH;
    const options = { now: () => now, maxAgeMs: 2 * DAY_MS, maxRecords: 2 };
    store = kind === "memory" ? memoryMonitoringStore(options) : fileMonitoringStore(root, options);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("returns isolated copies and rolls back a thrown or invalid mutation", async () => {
    expect(await store.read(networkId)).toEqual({ observations: [], preferences: {} });
    await expect(store.read(" ")).rejects.toThrow("requires a network ID");
    const committed = await store.update(networkId, (partition) => {
      partition.observations.push(record("original"));
      partition.preferences.notes = { example: "synthetic note" };
    });
    committed.observations[0]!.data.connected = false;
    committed.preferences.notes = false;
    await expect(store.update(networkId, (partition) => {
      partition.preferences.notes = false;
      throw new Error("stop");
    })).rejects.toThrow("stop");
    await expect(store.update(networkId, (partition) => {
      partition.observations.push(record("invalid timestamp", Infinity));
    })).rejects.toThrow();
    expect(await store.read(networkId)).toEqual({
      observations: [record("original")],
      preferences: { notes: { example: "synthetic note" } },
    });
  });

  it("serializes parallel mutations and keeps the first occurrence of a stable ID", async () => {
    await Promise.all([
      store.update(networkId, (partition) => {
        partition.observations.push(record("repeated", now - 1));
        partition.preferences.watched = true;
      }),
      store.update(networkId, (partition) => {
        partition.observations.unshift(record("repeated"));
        partition.observations.push(record("another"));
        partition.preferences.notes = "added concurrently";
      }),
    ]);
    expect(await store.read(networkId)).toEqual({
      observations: [record("repeated", now - 1), record("another")],
      preferences: { watched: true, notes: "added concurrently" },
    });
  });

  it("prunes by age and count, and applies a clamped retention preference", async () => {
    await store.update(networkId, (partition) => {
      partition.preferences.retentionDays = 0;
      partition.observations.push(
        record("expired", now - DAY_MS - 1),
        record("oldest", now - DAY_MS),
        record("recent", now - 1),
        record("newest"),
      );
    });
    const retained = await store.read(networkId);
    expect(retained.observations.map(({ id }) => id)).toEqual(["recent", "newest"]);
    expect(retained.preferences.retentionDays).toBe(1);
    now += DAY_MS;
    expect((await store.read(networkId)).observations.map(({ id }) => id)).toEqual(["newest"]);
    await store.update(networkId, (partition) => {
      partition.preferences.retentionDays = 999;
    });
    expect(await store.read(networkId)).toEqual({
      observations: [record("newest")],
      preferences: { retentionDays: 365 },
    });
  });

  it("uses configurable age bounds when there is no numeric network preference", async () => {
    await store.update(networkId, (partition) => {
      partition.observations.push(record("outside", now - 2 * DAY_MS - 1), record("edge", now - 2 * DAY_MS));
    });
    expect((await store.read(networkId)).observations.map(({ id }) => id)).toEqual(["edge"]);
    now += 1;
    expect((await store.read(networkId)).observations).toEqual([]);
  });

  it("clears only the selected history, and invalidates its collector coverage", async () => {
    await store.update(networkId, (partition) => {
      partition.observations.push(record("shared-id"));
      partition.preferences = { notes: "keep me", retentionDays: 7, collectorCoverage: { through: now } };
    });
    await store.update(otherNetworkId, (partition) => {
      partition.observations.push(record("shared-id"));
      partition.preferences.collectorCoverage = { through: now };
    });
    await store.clearHistory(networkId);
    const reader = kind === "memory" ? store : fileMonitoringStore(root, { now: () => now });
    expect(await reader.read(networkId)).toEqual({
      observations: [],
      preferences: { notes: "keep me", retentionDays: 7, historyRevision: 1 },
    });
    expect(await reader.read(otherNetworkId)).toEqual({
      observations: [record("shared-id")],
      preferences: { collectorCoverage: { through: now } },
    });
    await reader.clearHistory(networkId);
    expect((await reader.read(networkId)).preferences.historyRevision).toBe(2);
  });

  if (kind === "file") {
    it("serializes independent store objects in one process and uses private filenames and permissions", async () => {
      const directory = join(root, "monitoring");
      const first = fileMonitoringStore(directory, { now: () => now });
      const second = fileMonitoringStore(directory, { now: () => now });
      await Promise.all([
        first.update(networkId, (partition) => { partition.observations.push(record("first")); }),
        second.update(networkId, (partition) => { partition.observations.push(record("second")); }),
      ]);
      expect((await first.read(networkId)).observations.map(({ id }) => id)).toEqual(["first", "second"]);
      const files = await readdir(directory);
      expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)]);
      if (process.platform !== "win32") {
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
        expect((await stat(join(directory, files[0]!))).mode & 0o777).toBe(0o600);
      }
    });

    it.each(["invalid text", '{"version":1,"partition":{}}', '{"version":2,"partition":{"observations":[],"preferences":{}}}'])(
      "fails closed for invalid or unsupported files (%s)",
      async (content) => {
        await store.update(networkId, (partition) => { partition.observations.push(record("original")); });
        const [filename] = await readdir(root);
        const file = join(root, filename!);
        await writeFile(file, content);
        await expect(store.read(networkId)).rejects.toThrow("Invalid or unsupported monitoring storage");
        await expect(store.update(networkId, () => {})).rejects.toThrow("Invalid or unsupported monitoring storage");
        await expect(store.clearHistory(networkId)).rejects.toThrow("Invalid or unsupported monitoring storage");
        expect(await readFile(file, "utf8")).toBe(content);
      },
    );
  }
});

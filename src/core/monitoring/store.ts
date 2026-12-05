import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { MonitoringData, MonitoringPartition, MonitoringStore } from "./types";

const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_MS = 30 * DAY_MS;
const DEFAULT_MAX_RECORDS = 50_000;
const VERSION = 1;
export const CONFIG_SNAPSHOT_FEED = "wan-config";
const CONFIG_SNAPSHOT_LIMIT = 30;

const data = z.record(z.string(), z.json());
const finiteTime = z.number().finite();
const observation = z.strictObject({
  id: z.string().min(1),
  kind: z.string().min(1),
  observedAt: finiteTime,
  collectedAt: finiteTime,
  source: z.strictObject({
    kind: z.enum(["eero-cloud", "host", "demo", "fake", "local"]),
    viewpoint: z.string().optional(),
  }),
  freshness: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("current"), expiresAt: finiteTime }),
    z.strictObject({ state: z.literal("stale"), expiresAt: finiteTime }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.string() }),
    z.strictObject({ state: z.literal("historical") }),
  ]),
  data,
});
const partitionSchema = z.strictObject({
  observations: z.array(observation),
  preferences: data,
});


export type StoreOptions = {
  now?: () => number;
  maxAgeMs?: number;
  maxRecords?: number;
};

type PartitionAccess = {
  load(networkId: string): MonitoringPartition;
  save(networkId: string, partition: MonitoringPartition): void;
};

type Storage = {
  access<T>(create: boolean, run: (partitions: PartitionAccess) => T): T;
  readPreferences(networkId: string): MonitoringData;
  enabledNetworkIds(): string[];
  tryCollectorLease(owner: string, at: number, until: number): boolean;
  releaseCollectorLease(owner: string): void;
};

function emptyPartition(): MonitoringPartition {
  return { observations: [], preferences: {} };
}

type EnumerableMonitoringStore = MonitoringStore & {
  enabledNetworkIds(): Promise<string[]>;
  tryCollectorLease(owner: string, durationMs: number): Promise<boolean>;
  releaseCollectorLease(owner: string): Promise<void>;
};

function createStore(
  storage: Storage,
  { now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS, maxRecords = DEFAULT_MAX_RECORDS }: StoreOptions,
): EnumerableMonitoringStore {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0 || !Number.isSafeInteger(maxRecords) || maxRecords < 0) {
    throw new Error("Invalid monitoring retention limit");
  }

  function retain(partition: MonitoringPartition, at: number): MonitoringPartition {
    const days = partition.preferences.retentionDays;
    if (typeof days === "number") {
      partition.preferences.retentionDays = Math.min(365, Math.max(1, Math.trunc(days)));
    }
    const age = typeof partition.preferences.retentionDays === "number"
      ? partition.preferences.retentionDays * DAY_MS
      : maxAgeMs;
    const seen = new Set<string>();
    const observations = partition.observations
      .filter((record) => {
        if (seen.has(record.id)) return false;
        seen.add(record.id);
        return record.observedAt >= at - age;
      })
      .sort((a, b) => a.observedAt - b.observedAt);
    let snapshots = 0;
    const retained = observations.reverse().filter((record) =>
      record.kind !== CONFIG_SNAPSHOT_FEED || ++snapshots <= CONFIG_SNAPSHOT_LIMIT);
    return {
      observations: retained.slice(0, maxRecords).reverse(),
      preferences: partition.preferences,
    };
  }

  async function access(
    networkId: string,
    mutate?: (partition: MonitoringPartition) => void,
  ): Promise<MonitoringPartition> {
    if (!networkId.trim()) throw new Error("Monitoring requires a network ID");
    return storage.access(Boolean(mutate), (partitions) => {
      const original = partitions.load(networkId);
      const at = now();
      const current = retain(structuredClone(original), at);
      if (!mutate) {
        if (JSON.stringify(current) !== JSON.stringify(original)) {
          partitions.save(networkId, current);
        }
        return structuredClone(current);
      }
      const existing = new Map(current.observations.map((record) => [record.id, record]));
      const draft = structuredClone(current);
      mutate(draft);
      const validated = partitionSchema.parse(draft);
      validated.observations = validated.observations.map((record) => existing.get(record.id) ?? record);
      const next = retain(validated, at);
      partitions.save(networkId, next);
      return structuredClone(next);
    });
  }

  function readPreferences(networkId: string) {
    if (!networkId.trim()) throw new Error("Monitoring requires a network ID");
    return storage.readPreferences(networkId);
  }

  return {
    read: (networkId) => access(networkId),
    async readPreferences(networkId) {
      return readPreferences(networkId);
    },
    readPreferencesNow: readPreferences,
    update: access,
    async enabledNetworkIds() {
      return storage.enabledNetworkIds();
    },
    async tryCollectorLease(owner, durationMs) {
      const at = now();
      return storage.tryCollectorLease(owner, at, at + durationMs);
    },
    async releaseCollectorLease(owner) {
      storage.releaseCollectorLease(owner);
    },
    async clearHistory(networkId) {
      await access(networkId, (partition) => {
        partition.observations = [];
        delete partition.preferences.collectorCoverage;
        const revision = partition.preferences.historyRevision;
        partition.preferences.historyRevision = (typeof revision === "number" ? revision : 0) + 1;
      });
    },
  };
}

export function memoryMonitoringStore(options: StoreOptions = {}): EnumerableMonitoringStore {
  const partitions = new Map<string, MonitoringPartition>();
  let lease: { owner: string; until: number } | undefined;
  return createStore({
    access(_create, run) {
      return run({
        load: (networkId) => partitions.get(networkId) ?? emptyPartition(),
        save: (networkId, partition) => { partitions.set(networkId, partition); },
      });
    },
    readPreferences(networkId) {
      return structuredClone(partitions.get(networkId)?.preferences ?? {});
    },
    enabledNetworkIds() {
      return Array.from(partitions)
        .filter(([, partition]) => partition.preferences.enabled === true)
        .map(([networkId]) => networkId)
        .sort();
    },
    tryCollectorLease(owner, at, until) {
      if (lease && lease.owner !== owner && lease.until > at) return false;
      lease = { owner, until };
      return true;
    },
    releaseCollectorLease(owner) {
      if (lease?.owner === owner) lease = undefined;
    },
  }, options);
}

export function fileMonitoringStore(root: string, options: StoreOptions = {}): EnumerableMonitoringStore {
  const directory = resolve(root);
  const file = join(directory, "monitoring.sqlite");

  function connect(create: boolean): DatabaseSync | undefined {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
    try {
      statSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return undefined;
      if (!sqlite) throw new Error("Persistent monitoring requires a runtime with node:sqlite");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        closeSync(openSync(file, "wx", 0o600));
      } catch (openError) {
        if ((openError as NodeJS.ErrnoException).code !== "EEXIST") throw openError;
      }
    }

    if (!sqlite) throw new Error("Persistent monitoring requires a runtime with node:sqlite");
    return new sqlite.DatabaseSync(file);
  }

  function transaction<T>(db: DatabaseSync, run: () => T): T {
    try {
      db.exec("PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        db.exec(`
          CREATE TABLE monitoring_partitions (
            network_id TEXT PRIMARY KEY NOT NULL,
            observations TEXT NOT NULL,
            preferences TEXT NOT NULL
          );
          CREATE TABLE monitoring_collector (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            owner TEXT NOT NULL,
            expires_at INTEGER NOT NULL
          );
          PRAGMA user_version = ${VERSION};
        `);
      } else if (version !== VERSION) {
        throw new Error("Invalid or unsupported monitoring storage");
      }

      const result = run();
      db.exec("COMMIT");
      return result;
    } finally {
      // Closing rolls back any transaction that did not commit.
      db.close();
    }
  }

  function decode(row: Record<string, unknown>): MonitoringPartition {
    try {
      if (typeof row.observations !== "string" || typeof row.preferences !== "string") throw new Error("Invalid row");
      return partitionSchema.parse({
        observations: JSON.parse(row.observations),
        preferences: JSON.parse(row.preferences),
      });
    } catch {
      throw new Error("Invalid or unsupported monitoring storage");
    }
  }

  return createStore({
    access(create, run) {
      const db = connect(create);
      if (!db) {
        return run({ load: emptyPartition, save: () => { throw new Error("Monitoring storage is missing"); } });
      }
      return transaction(db, () => run({
        load(networkId) {
          const row = db.prepare(
            "SELECT observations, preferences FROM monitoring_partitions WHERE network_id = ?",
          ).get(networkId);
          return row ? decode(row) : emptyPartition();
        },
        save(networkId, partition) {
          db.prepare(`
            INSERT INTO monitoring_partitions (network_id, observations, preferences) VALUES (?, ?, ?)
            ON CONFLICT (network_id) DO UPDATE SET observations = excluded.observations, preferences = excluded.preferences
          `).run(networkId, JSON.stringify(partition.observations), JSON.stringify(partition.preferences));
        },
      }));
    },
    readPreferences(networkId) {
      const db = connect(false);
      if (!db) return {};
      try {
        db.exec("PRAGMA busy_timeout = 100");
        if (db.prepare("PRAGMA user_version").get()?.user_version !== VERSION) {
          throw new Error("Invalid or unsupported monitoring storage");
        }
        const row = db.prepare("SELECT preferences FROM monitoring_partitions WHERE network_id = ?").get(networkId);
        return row ? data.parse(JSON.parse(z.string().parse(row.preferences))) : {};
      } finally {
        db.close();
      }
    },
    enabledNetworkIds() {
      const db = connect(false);
      if (!db) return [];
      return transaction(db, () => db.prepare(`
        SELECT network_id FROM monitoring_partitions
        WHERE json_type(preferences, '$.enabled') = 'true'
        ORDER BY network_id
      `).all().map(({ network_id }) => z.string().parse(network_id)));
    },
    tryCollectorLease(owner, at, until) {
      const db = connect(false);
      if (!db) return false;
      return transaction(db, () => Number(db.prepare(`
        INSERT INTO monitoring_collector VALUES (1, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
        WHERE monitoring_collector.owner = excluded.owner OR monitoring_collector.expires_at <= ?
      `).run(owner, until, at).changes) === 1);
    },
    releaseCollectorLease(owner) {
      const db = connect(false);
      if (db) transaction(db, () => db.prepare("DELETE FROM monitoring_collector WHERE owner = ?").run(owner));
    },
  }, options);
}

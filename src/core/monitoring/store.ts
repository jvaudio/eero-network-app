import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { MonitoringPartition, MonitoringStore } from "./types";

const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_MS = 30 * DAY_MS;
const DEFAULT_MAX_RECORDS = 50_000;
const VERSION = 1;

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
const envelopeSchema = z.strictObject({
  version: z.literal(VERSION),
  partition: partitionSchema,
});

type StoreOptions = {
  now?: () => number;
  maxAgeMs?: number;
  maxRecords?: number;
};

type Storage = {
  load(networkId: string): Promise<MonitoringPartition>;
  save(networkId: string, partition: MonitoringPartition): Promise<void>;
};

function emptyPartition(): MonitoringPartition {
  return { observations: [], preferences: {} };
}

// Each pending promise always resolves so a failed operation cannot poison the queue.
function serialize<T>(pending: Map<string, Promise<void>>, key: string, run: () => Promise<T>): Promise<T> {
  const result = (pending.get(key) ?? Promise.resolve()).then(run);
  const tail = result.then(() => undefined, () => undefined);
  pending.set(key, tail);
  void tail.then(() => {
    if (pending.get(key) === tail) pending.delete(key);
  });
  return result;
}

function createStore(
  storage: Storage,
  pending: Map<string, Promise<void>>,
  queueKey: (networkId: string) => string,
  { now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS, maxRecords = DEFAULT_MAX_RECORDS }: StoreOptions,
): MonitoringStore {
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
    return {
      observations: observations.slice(Math.max(0, observations.length - maxRecords)),
      preferences: partition.preferences,
    };
  }

  function access(
    networkId: string,
    mutate?: (partition: MonitoringPartition) => void,
  ): Promise<MonitoringPartition> {
    if (!networkId.trim()) return Promise.reject(new Error("Monitoring requires a network ID"));
    return serialize(pending, queueKey(networkId), async () => {
      const original = await storage.load(networkId);
      const at = now();
      const current = retain(structuredClone(original), at);
      if (!mutate) {
        if (JSON.stringify(current) !== JSON.stringify(original)) {
          await storage.save(networkId, current);
        }
        return structuredClone(current);
      }
      const existing = new Map(current.observations.map((record) => [record.id, record]));
      const draft = structuredClone(current);
      mutate(draft);
      const validated = partitionSchema.parse(draft);
      validated.observations = validated.observations.map((record) => existing.get(record.id) ?? record);
      const next = retain(validated, at);
      await storage.save(networkId, next);
      return structuredClone(next);
    });
  }

  return {
    read: (networkId) => access(networkId),
    update: access,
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

export function memoryMonitoringStore(options: StoreOptions = {}): MonitoringStore {
  const partitions = new Map<string, MonitoringPartition>();
  return createStore({
    async load(networkId) {
      return partitions.get(networkId) ?? emptyPartition();
    },
    async save(networkId, partition) {
      partitions.set(networkId, partition);
    },
  }, new Map(), (networkId) => networkId, options);
}

const fileOperations = new Map<string, Promise<void>>();

export function fileMonitoringStore(root: string, options: StoreOptions = {}): MonitoringStore {
  const directory = resolve(root);
  const fileFor = (networkId: string) => {
    const hash = createHash("sha256").update(networkId).digest("hex");
    return join(directory, `${hash}.json`);
  };

  return createStore({
    async load(networkId) {
      let text: string;
      try {
        text = await readFile(fileFor(networkId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyPartition();
        throw error;
      }
      try {
        const envelope: unknown = JSON.parse(text);
        return envelopeSchema.parse(envelope).partition;
      } catch {
        throw new Error("Invalid or unsupported monitoring storage");
      }
    },
    async save(networkId, partition) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = fileFor(networkId);
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      const handle = await open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify({ version: VERSION, partition }), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  }, fileOperations, fileFor, options);
}

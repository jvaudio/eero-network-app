import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const timestamp = z.number().int().nonnegative();
const identifier = z.string().min(1);
const scopeSchema = z.object({ ownerId: identifier, networkId: identifier }).strict();
const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("guest") }).strict(),
  z.object({ kind: z.literal("device"), id: identifier }).strict(),
  z.object({ kind: z.literal("profile"), id: identifier }).strict(),
]);
const recordSchema = z.object({
  id: z.string().uuid(),
  scope: scopeSchema,
  target: targetSchema,
  expected: z.literal(true),
  desired: z.literal(false),
  expiresAt: timestamp,
  retryAt: timestamp,
  attempts: z.object({ start: timestamp, finish: timestamp }).strict(),
  phase: z.enum(["starting", "armed", "finishing", "completed", "overridden", "cancelled", "unverified"]),
  verification: z.enum(["pending", "matched", "mismatch", "unavailable"]),
}).strict();
const storeSchema = z.object({ version: z.literal(1), timers: z.array(recordSchema) }).strict();

export type TimerScope = z.infer<typeof scopeSchema>;
export type TimerTarget = z.infer<typeof targetSchema>;
export type TimerRecord = z.infer<typeof recordSchema>;
type Store = z.infer<typeof storeSchema>;

export class TimerError extends Error {
  constructor(
    readonly code: "active_timer" | "invalid_expiry" | "guest_disabled" | "already_paused" | "invalid_store",
    message: string,
  ) {
    super(message);
    this.name = "TimerError";
  }
}

/** The adapter can report a positive override signal, such as a now-active profile schedule. */
export class TimerOverride extends Error {}

/**
 * State means paused for profiles/devices and enabled for guest Wi-Fi.
 * Resolve the exact owner's current session and network on every call. Reads must be
 * fresh, and both methods must reject unavailable sessions and missing targets.
 */
export interface TimerAdapter {
  read(scope: TimerScope, target: TimerTarget): Promise<boolean>;
  write(scope: TimerScope, target: TimerTarget, value: boolean): Promise<void>;
}

interface TimerOptions {
  path: string;
  clock?: { now(): number };
  retryMs?: number;
  maxAttempts?: number;
}

const operations = new Map<string, Promise<unknown>>();
const historyPerTarget = 5;

function sameScope(left: TimerScope, right: TimerScope): boolean {
  return left.ownerId === right.ownerId && left.networkId === right.networkId;
}

function sameTarget(left: TimerTarget, right: TimerTarget): boolean {
  return left.kind === right.kind && ("id" in left ? "id" in right && left.id === right.id : true);
}

export function isActiveTimer(timer: TimerRecord): boolean {
  return timer.phase === "starting" || timer.phase === "armed" || timer.phase === "finishing";
}

export class TimerService {
  private readonly path: string;
  private readonly clock: { now(): number };
  private readonly retryMs: number;
  private readonly maxAttempts: number;

  constructor(options: TimerOptions) {
    this.path = resolve(options.path);
    this.clock = options.clock ?? Date;
    this.retryMs = timestamp.positive().parse(options.retryMs ?? 30_000);
    this.maxAttempts = timestamp.positive().parse(options.maxAttempts ?? 3);
  }

  async list(scope: TimerScope, target?: TimerTarget): Promise<TimerRecord[]> {
    return this.serialize(async () => (await this.load()).timers.filter(
      (timer) => sameScope(timer.scope, scope) && (!target || sameTarget(timer.target, target)),
    ));
  }

  async pendingScopes(ownerId: string): Promise<TimerScope[]> {
    return this.serialize(async () => {
      const scopes = new Map<string, TimerScope>();
      for (const timer of (await this.load()).timers) {
        if (timer.scope.ownerId === ownerId && isActiveTimer(timer)) {
          scopes.set(timer.scope.networkId, timer.scope);
        }
      }
      return [...scopes.values()];
    });
  }

  async hasPending(): Promise<boolean> {
    return this.serialize(async () => (await this.load()).timers.some(isActiveTimer));
  }

  async start(scope: TimerScope, target: TimerTarget, expiresAt: number, adapter: TimerAdapter): Promise<TimerRecord> {
    return this.serialize(async () => {
      const store = await this.load();
      const timer = recordSchema.parse({
        id: randomUUID(),
        scope,
        target,
        expected: true,
        desired: false,
        expiresAt,
        retryAt: 0,
        attempts: { start: 0, finish: 0 },
        phase: "starting",
        verification: "pending",
      });
      if (this.active(store, timer.scope, timer.target)) {
        throw new TimerError("active_timer", "This target already has an active timer.");
      }
      if (expiresAt <= this.clock.now()) throw new TimerError("invalid_expiry", "The timer must expire in the future.");
      const observed = await adapter.read(timer.scope, timer.target);
      if (expiresAt <= this.clock.now()) {
        throw new TimerError("invalid_expiry", "The timer expired while checking the target.");
      }
      if (timer.target.kind === "guest") {
        if (!observed) {
          throw new TimerError("guest_disabled", "Guest Wi-Fi must be enabled before scheduling shutoff.");
        }
        timer.phase = "armed";
        timer.verification = "matched";
      } else if (observed) {
        throw new TimerError("already_paused", "The target is already paused.");
      }
      const history = store.timers.filter((prior) =>
        sameScope(prior.scope, timer.scope) && sameTarget(prior.target, timer.target));
      const dropped = new Set(history.slice(0, Math.max(0, history.length - historyPerTarget)).map((prior) => prior.id));
      store.timers = store.timers.filter((prior) => !dropped.has(prior.id));
      store.timers.push(timer);
      await this.save(store);
      if (timer.phase === "starting") await this.writeAndVerify(store, timer, adapter, "start");
      return timer;
    });
  }

  async cancel(scope: TimerScope, target: TimerTarget, id: string): Promise<boolean> {
    return this.serialize(async () => {
      const store = await this.load();
      const timer = this.active(store, scope, target);
      if (!timer || timer.id !== id) return false;
      timer.phase = "cancelled";
      await this.save(store);
      return true;
    });
  }

  /** Explicit local mutations use the same queue as timer processing. */
  async override<T>(scope: TimerScope, target: TimerTarget, action: () => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const store = await this.load();
      const timer = this.active(store, scope, target);
      const result = await action();
      if (timer) {
        timer.phase = "overridden";
        await this.save(store);
      }
      return result;
    });
  }

  /** Process on foreground startup, wake or periodic polling for a known session and site. */
  async process(scope: TimerScope, adapter: TimerAdapter): Promise<void> {
    return this.serialize(async () => {
      const store = await this.load();
      for (const timer of store.timers) {
        const now = this.clock.now();
        if (!sameScope(timer.scope, scope) || !isActiveTimer(timer) || now < timer.retryAt) continue;
        const observed = await this.observe(timer, adapter);
        if (observed === undefined) {
          await this.save(store);
          continue;
        }
        await this.reconcile(store, timer, adapter, observed);
      }
    });
  }

  private async reconcile(store: Store, timer: TimerRecord, adapter: TimerAdapter, observed: boolean): Promise<void> {
    const expired = this.clock.now() >= timer.expiresAt;
    if (timer.phase === "armed" && !expired && observed === timer.expected &&
      timer.verification === "matched" && timer.retryAt === 0) return;

    if (timer.phase === "starting") {
      if (observed === timer.expected) {
        // The process can stop after staging an intent and before attempting the write.
        timer.phase = timer.attempts.start === 0 ? "overridden" : "armed";
        timer.verification = "matched";
        timer.retryAt = 0;
      } else if (expired) {
        timer.phase = "completed";
        timer.verification = "matched";
      } else {
        await this.writeAndVerify(store, timer, adapter, "start");
        return;
      }
    } else if (observed !== timer.expected) {
      timer.phase = timer.phase === "finishing" ? "completed" : "overridden";
    }

    if (timer.phase === "finishing" || (timer.phase === "armed" && expired)) {
      await this.writeAndVerify(store, timer, adapter, "finish");
      return;
    }

    timer.verification = "matched";
    timer.retryAt = 0;
    await this.save(store);
  }

  private async writeAndVerify(
    store: Store, timer: TimerRecord, adapter: TimerAdapter, operation: "start" | "finish",
  ): Promise<void> {
    if (timer.attempts[operation] >= this.maxAttempts) {
      timer.phase = "unverified";
      timer.verification = "mismatch";
      await this.save(store);
      return;
    }

    const wanted = operation === "start" ? timer.expected : timer.desired;
    timer.phase = operation === "start" ? "starting" : "finishing";
    timer.attempts[operation] += 1;
    timer.verification = "pending";
    timer.retryAt = this.clock.now() + this.retryMs;
    await this.save(store);

    if (operation === "start" && this.clock.now() >= timer.expiresAt) {
      timer.phase = "completed";
      timer.verification = "matched";
      await this.save(store);
      return;
    }

    // A lost acknowledgement still may mean the write applied.
    try {
      await adapter.write(timer.scope, timer.target, wanted);
    } catch (error) {
      if (error instanceof TimerOverride) {
        timer.phase = "overridden";
        timer.verification = "matched";
        await this.save(store);
        return;
      }
      // Reconcile via a fresh read before deciding whether to write again.
    }

    const observed = await this.observe(timer, adapter);
    if (observed === wanted) {
      timer.phase = operation === "start" ? "armed" : "completed";
      timer.verification = "matched";
      timer.retryAt = 0;
    } else if (observed !== undefined) {
      timer.verification = "mismatch";
    }
    await this.save(store);
  }

  private async observe(timer: TimerRecord, adapter: TimerAdapter): Promise<boolean | undefined> {
    try {
      return await adapter.read(timer.scope, timer.target);
    } catch (error) {
      if (error instanceof TimerOverride) {
        timer.phase = "overridden";
        timer.verification = "matched";
        return undefined;
      }
      timer.verification = "unavailable";
      timer.retryAt = this.clock.now() + this.retryMs;
      return undefined;
    }
  }

  private active(store: Store, scope: TimerScope, target: TimerTarget): TimerRecord | undefined {
    return store.timers.find((timer) =>
      sameScope(timer.scope, scope) && sameTarget(timer.target, target) && isActiveTimer(timer));
  }

  private async load(): Promise<Store> {
    let contents: string;
    try {
      contents = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, timers: [] };
      throw error;
    }
    try {
      return storeSchema.parse(JSON.parse(contents));
    } catch {
      throw new TimerError("invalid_store", "The timer store could not be read. No timer changes were applied.");
    }
  }

  private async save(store: Store): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(storeSchema.parse(store)), { flag: "wx", mode: 0o600 });
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = operations.get(this.path) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    operations.set(this.path, current);
    return current.finally(() => {
      if (operations.get(this.path) === current) operations.delete(this.path);
    });
  }
}

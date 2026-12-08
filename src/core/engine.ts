/**
 * The engine: the only way state changes or eero is called. Surfaces call
 * `execute(id, params)`; it looks up the spec, validates params, checks the
 * session, resolves the network, enforces confirmation, runs the command
 * (through a small query cache, with writes serialised per network) and
 * returns `{ ok, result }` or `{ ok: false, error }`. It never throws.
 * See docs/architecture/engine.md.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Backend } from "./backend";
import { CommandError, type ExecuteResult, toExecuteError } from "./errors";
import { ACCESS_SETTING, denial, FULL_GRANT, type Grant, levelOf } from "./access";
import type { AppSettings, HostEvent, Id } from "./model";
import { type AuditLog, auditEntry, fileAudit } from "./audit";
import { CACHE_NETWORKS, TTL, type Topic, WRITE_SETTLE_SEC } from "./poll";
import { type CommandInfo, createRegistry, type RegisteredCommand } from "./registry";
import {
  type AnyCommand,
  type CommandContext,
  type HostInfo,
  needsConfirm,
  type RefCandidate,
  type RefKind,
  type SettingsStore,
  type Surface,
} from "./spec";
import { timerAdapter, timerOverride, timerOwner } from "./commands/timer";
import type { TimerService } from "./timers/service";
import { withBoundEeroSession } from "./eero/client";
import { withCommand } from "./eero/inspect";
import { demoOperationsSource } from "./ops/demo";
import { SiteOperations, type OperationsOptions, type SiteInventoryReader } from "./ops/operations";
import { siteWanEvidence } from "./ops/monitoring";
import { providerOperationsSource, type SiteProviderSidecar } from "./ops/provider";
import { fileMonitoringStore, memoryMonitoringStore } from "./monitoring/store";
import type { MonitoringStore } from "./monitoring/types";

export type EngineOptions = {
  backend: Backend;
  operations?: SiteOperations;
  operationsOptions?: Omit<OperationsOptions, "source" | "now" | "evaluateOnRead" | "readInventory">;
  siteProviderSidecar?: SiteProviderSidecar;
  siteProviderInventory?: SiteInventoryReader;
  /** Defaults to every spec in src/core/commands. */
  commands?: AnyCommand[];
  /** Defaults to an in-memory store. */
  settings?: SettingsStore;
  surface?: Surface;
  /** The desktop host owns the persistent timer store and background lifecycle. */
  timers?: TimerService;
  host?: Partial<HostInfo>;
  /** Epoch ms; injectable for tests. */
  clock?: () => number;
  /**
   * Where CLI and MCP calls are recorded. Default: `audit.jsonl` in
   * `host.configDir` for cli and mcp on the live backend; none for the UI,
   * demo, fake, or without a config dir. null turns it off.
   */
  audit?: AuditLog | null;
  /**
   * Check the CLI and MCP access levels (security.md#access-levels). Default
   * on for cli and mcp on the live backend; demo and fake runs change nothing
   * real, so they are not limited.
   */
  enforceAccess?: boolean;
  monitoring?: MonitoringStore;
};

/** How one `execute` call runs, beside its params. */
export type ExecuteOptions = {
  /**
   * For a query: skip the cached answer and read the backend again (the
   * header Refresh). The fresh result replaces the cached one, so other
   * readers share it. Ignored for writes.
   */
  fresh?: boolean;
  /** In-process query observer. Cache hits retain the original fetch time. */
  onObserved?: (fetchedAt: number) => void;
};

export interface Engine {
  readonly backend: Backend;
  readonly monitoring: MonitoringStore;
  readonly operations?: SiteOperations;
  execute<R = unknown>(id: string, params?: unknown, options?: ExecuteOptions): Promise<ExecuteResult<R>>;
  /** The registry as JSON, for window.mesh.commands(), `meshly commands` and MCP. */
  commands(): CommandInfo[];
  /** Host events (session.changed, network.selected). Returns an unsubscribe. */
  onEvent(listener: (event: HostEvent) => void): () => void;
  selectedNetworkId(): Id | null;
  processTimers?(): Promise<void>;
  /** What this engine's surface may run now: the saved level and Reveal secrets for cli and mcp, everything for the window and unlimited runs. */
  access(): Promise<Grant>;
}

// ---------------------------------------------------------------------------
// Settings stores

export const DEFAULT_SETTINGS: AppSettings = {
  lastNetworkId: null,
  userAgent: null,
  planMbps: {},
  desktopNotifications: {},
  openOnLaunch: null,
  autoUpdate: true,
  autoCheckUpdates: true,
  installUpdatesOnQuit: false,
  updateChannel: "latest",
  runInTray: false,
  cliAccess: "full",
  mcpAccess: "changes",
  revealSecrets: false,
};

function updatePreferences(patch: Partial<AppSettings>): Partial<AppSettings> {
  const autoCheck = typeof patch.autoCheckUpdates === "boolean" ? patch.autoCheckUpdates : patch.autoUpdate;
  return typeof autoCheck === "boolean" ? { ...patch, autoCheckUpdates: autoCheck, autoUpdate: autoCheck } : patch;
}

export function memorySettings(initial: Partial<AppSettings> = {}): SettingsStore {
  let current: AppSettings = { ...DEFAULT_SETTINGS, ...updatePreferences(initial) };
  return {
    get: async () => current,
    update: async (patch) => {
      current = { ...current, ...updatePreferences(patch) };
      return current;
    },
  };
}

/**
 * settings.json in the config dir, written atomically on change. The app,
 * the CLI and MCP servers share the file, so `update` and `reload` read it
 * again first: one process never writes back another's stale copy, and a
 * long-running MCP server sees an access level changed in the window.
 * `initial` fills fields the file does not have (the demo hosts pass the demo plan).
 */
export function fileSettings(path: string, initial: Partial<AppSettings> = {}): SettingsStore {
  let current: Promise<AppSettings> | null = null;
  /** The settings this process last read or wrote, for when the file is missing. */
  let last: AppSettings | null = null;
  let writing: Promise<unknown> = Promise.resolve();
  /** The file, or null when it is missing or unreadable. */
  const readFileSettings = async (): Promise<Partial<AppSettings> | null> => {
    try {
      const raw: unknown = JSON.parse(await readFile(path, "utf8"));
      return raw && typeof raw === "object" ? (raw as Partial<AppSettings>) : null;
    } catch {
      return null;
    }
  };
  /** The file over the defaults; without a file, what this process last had. */
  const load = async (): Promise<AppSettings> => {
    const disk = await readFileSettings();
    const defaults = { ...DEFAULT_SETTINGS, ...updatePreferences(initial) };
    last = disk ? { ...defaults, ...updatePreferences(disk), installUpdatesOnQuit: disk.installUpdatesOnQuit === true } : (last ?? defaults);
    return last;
  };
  const save = async (s: AppSettings) => {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, path);
  };
  return {
    get: () => (current ??= load()),
    reload: () => {
      const next = writing.then(load);
      current = next;
      return next;
    },
    update: (patch) => {
      // One update at a time, each on a fresh read, so none is lost.
      const run = writing.then(async () => {
        const next = { ...(await load()), ...updatePreferences(patch) };
        last = next;
        current = Promise.resolve(next);
        await save(next).catch(() => undefined);
        return next;
      });
      writing = run.catch(() => undefined);
      return run;
    },
  };
}

// ---------------------------------------------------------------------------
// Query cache

type CacheEntry = { promise: Promise<unknown>; topic: Topic; net: Id | null; expires: number; fetchedAt: number };

function createCache(now: () => number, keepNetworks = CACHE_NETWORKS) {
  const entries = new Map<string, CacheEntry>();
  /** Topic to the future times at which cached data fetched before them becomes stale. */
  const staleAt = new Map<Topic, number[]>();
  /** Networks with cached entries, most recently used first. */
  const recent: Id[] = [];

  /** Marks a network as used; entries of networks beyond the last `keepNetworks` are dropped. */
  const touch = (net: Id | null) => {
    if (net === null || recent[0] === net) return;
    const i = recent.indexOf(net);
    if (i > 0) recent.splice(i, 1);
    recent.unshift(net);
    for (const old of recent.splice(keepNetworks)) {
      for (const [k, e] of entries) if (e.net === old) entries.delete(k);
    }
  };

  return {
    /** The cached answer while it is fresh, else `load()`. `fresh` always loads and replaces the entry. */
    get<T>(key: string, topic: Topic, net: Id | null, ttlSec: number, load: () => Promise<T>, options?: ExecuteOptions): Promise<T> {
      touch(net);
      const hit = entries.get(key);
      if (hit && !options?.fresh && now() < hit.expires) {
        options?.onObserved?.(hit.fetchedAt);
        return hit.promise as Promise<T>;
      }
      const fetchedAt = now();
      options?.onObserved?.(fetchedAt);
      const entry: CacheEntry = { promise: load(), topic, net, expires: Number.POSITIVE_INFINITY, fetchedAt };
      entries.set(key, entry);
      entry.promise.then(
        () => {
          // The first stale mark after the fetch caps it; marks already passed are dropped.
          const marks = (staleAt.get(topic) ?? []).filter((t) => t > now());
          if (marks.length) staleAt.set(topic, marks);
          else staleAt.delete(topic);
          const cap = Math.min(Number.POSITIVE_INFINITY, ...marks.filter((t) => t > fetchedAt));
          entry.expires = Math.min(entry.expires, fetchedAt + ttlSec * 1000, cap);
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        },
      );
      return entry.promise as Promise<T>;
    },
    invalidate(topics: Topic[], at: number) {
      for (const topic of topics) {
        if (at > now()) staleAt.set(topic, [...(staleAt.get(topic) ?? []).filter((t) => t > now() && t !== at), at]);
        for (const e of entries.values()) if (e.topic === topic) e.expires = Math.min(e.expires, at);
      }
    },
    clear() {
      entries.clear();
      staleAt.clear();
      recent.length = 0;
    },
  };
}

const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );

// ---------------------------------------------------------------------------
// Refs

const norm = (s: string) => s.trim().toLowerCase();
const macKey = (s: string) => norm(s).replace(/[:-]/g, "");

/** An id or exact case-insensitive name to one id. */
export function matchRef(ref: string, candidates: RefCandidate[], kind = "item"): Id {
  const want = norm(ref);
  const byId = candidates.filter((c) => norm(c.id) === want || macKey(c.id) === macKey(ref));
  if (byId.length === 1 && byId[0]) return byId[0].id;
  const byName = candidates.filter((c) => c.names.some((n) => typeof n === "string" && norm(n) === want));
  const ids = [...new Set(byName.map((c) => c.id))];
  if (ids.length === 1 && ids[0]) return ids[0];
  if (ids.length > 1) {
    const matches = byName.map((c) => ({ id: c.id, name: c.names.find((n): n is string => typeof n === "string") ?? c.id }));
    throw new CommandError("bad_params", `"${ref}" matches ${ids.length} ${kind}s; use an id.`, { matches });
  }
  throw new CommandError("bad_params", `No ${kind} matches "${ref}".`);
}

// ---------------------------------------------------------------------------
// Engine

export function createEngine(opts: EngineOptions): Engine {
  const { backend } = opts;
  const now = opts.clock ?? Date.now;
  const settings = opts.settings ?? memorySettings();
  const surface = opts.surface ?? "ui";
  const host: HostInfo = { version: "0.0.0", electron: null, configDir: null, keychainName: null, install: "dev", ...opts.host };
  const monitoring = opts.monitoring ?? (host.configDir && backend.kind === "eero"
    ? fileMonitoringStore(join(host.configDir, backend.fake ? "monitoring-fake" : "monitoring"), { now })
    : memoryMonitoringStore({ now }));
  const source = backend.kind === "demo"
    ? demoOperationsSource(backend, now, opts.siteProviderSidecar)
    : backend.siteOperations && providerOperationsSource(
      backend.siteOperations,
      opts.siteProviderSidecar,
      async siteId => siteWanEvidence(monitoring, backend.fake ? "fake" : "host", siteId, now()).then(evidence => evidence.incidents),
    );
  const operations = opts.operations ?? (source && new SiteOperations({
    source, now, evaluateOnRead: backend.kind === "demo",
    readInventory: opts.siteProviderInventory,
    collectionEnabled: async siteId => (monitoring.readPreferences
      ? await monitoring.readPreferences(siteId) : (await monitoring.read(siteId)).preferences).enabled === true,
    ...opts.operationsOptions,
  }));
  const registry = createRegistry(opts.commands, { backend: backend.kind });
  const cache = createCache(now);
  // Demo and fake runs change nothing real, and may run with the real config dir, so only live ones are audited.
  const live = backend.kind === "eero" && !backend.fake;
  const audit =
    opts.audit !== undefined ? opts.audit : surface !== "ui" && live && host.configDir ? fileAudit(join(host.configDir, "audit.jsonl")) : null;
  /** The surface whose access level applies, or null when this engine is not limited. */
  const limited = surface !== "ui" && (opts.enforceAccess ?? live) ? surface : null;
  /** The level and Reveal secrets, read fresh each time: the window may change them while an MCP server runs. */
  const accessGrant = async (): Promise<Grant> => {
    if (!limited) return FULL_GRANT;
    const field = ACCESS_SETTING[limited];
    const current = await (settings.reload ? settings.reload() : settings.get());
    return { level: levelOf(current[field], DEFAULT_SETTINGS[field]), secrets: current.revealSecrets === true };
  };
  const listeners = new Set<(e: HostEvent) => void>();
  const writeQueues = new Map<string, Promise<unknown>>();
  const timers = surface === "ui" ? opts.timers : undefined;
  function writeInOrder<T>(networkId: Id | null, work: () => Promise<T>): Promise<T> {
    // This desktop shares one session across sites. Account changes and background
    // writes must be serialized together so the session cannot swap mid-mutation.
    const key = timers ? "_" : (networkId ?? "_");
    const previous = writeQueues.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    writeQueues.set(key, result.catch(() => undefined));
    return result;
  }
  let timerRun: Promise<void> | undefined;
  function processTimers(): Promise<void> {
    if (!timers) return Promise.resolve();
    return timerRun ??= writeInOrder(null, () => withBoundEeroSession(async () => {
      if (!await timers.hasPending() || !(await backend.auth.status()).signedIn) return;
      const owner = await timerOwner(backend);
      const scopes = await timers.pendingScopes(owner);
      if (!scopes.length) return;
      const networks = new Set((await backend.network.list()).map((network) => network.id));
      for (const scope of scopes) {
        if (!networks.has(scope.networkId)) continue;
        const context = makeContext(scope.networkId);
        await timers.process(scope, timerAdapter(context, owner));
      }
    })).catch(() => {
      // The next tick will check reachability again. An unreadable or invalid
      // store remains intact and never causes a background mutation.
    }).finally(() => { timerRun = undefined; });
  }
  let selected: Id | null | undefined; // undefined until read from settings

  const emit = (event: HostEvent) => {
    if (event.type === "session.changed") operations?.clear();
    for (const l of listeners) {
      try {
        l(event);
      } catch {
        // A listener failing must not break the command.
      }
    }
  };

  const listNetworks = () => cache.get("account|ref:network", "account", null, TTL.account, () => backend.network.list());

  const selectedId = async (): Promise<Id | null> => {
    if (selected === undefined) selected = (await settings.get()).lastNetworkId;
    return selected;
  };

  const setSelected = async (id: Id, announce: boolean) => {
    const changed = selected !== id;
    selected = id;
    await settings.update({ lastNetworkId: id });
    if (announce || changed) emit({ type: "network.selected", networkId: id });
  };

  /** `networkId` param, else the selection, else the first network. */
  const resolveNetwork = async (ref: string | undefined): Promise<Id> => {
    const list = await listNetworks();
    const candidates = list.map((n) => ({ id: n.id, names: [n.name, n.nickname] }));
    if (ref) return matchRef(ref, candidates, "network");
    const current = await selectedId();
    if (current && list.some((n) => n.id === current)) return current;
    const first = list[0];
    if (!first) throw new CommandError("bad_params", "This account has no networks.");
    await setSelected(first.id, false);
    return first.id;
  };

  const refSources: Record<RefKind, (net: Id | null) => Promise<RefCandidate[]>> = {
    network: async () => (await listNetworks()).map((n) => ({ id: n.id, names: [n.name, n.nickname] })),
    eero: async (net) =>
      (await cache.get(`eeros|${net}|ref:eero`, "eeros", net, TTL.eeros, () => backend.eero.list(need(net)))).map((e) => ({
        id: e.id,
        names: [e.location, e.serial, e.mac],
      })),
    device: async (net) =>
      (await cache.get(`devices|${net}|ref:device`, "devices", net, TTL.devices, () => backend.device.list(need(net)))).map((d) => ({
        id: d.id,
        names: [d.name, d.nickname, d.hostname, d.mac],
      })),
    profile: async (net) =>
      (await cache.get(`profiles|${net}|ref:profile`, "profiles", net, TTL.profiles, () => backend.profile.list(need(net)))).map((p) => ({
        id: p.id,
        names: [p.name],
      })),
  };

  function need(net: Id | null): Id {
    if (!net) throw new CommandError("bad_params", "No network selected.");
    return net;
  }

  const makeContext = (networkId: Id | null): CommandContext => {
    const context: CommandContext = {
      operations,
      backend,
      surface,
      host,
      settings,
      monitoring,
      timers,
      networkId,
      get net() {
        return need(networkId);
      },
      get selectedNetworkId() {
        return selected ?? null;
      },
      selectNetwork: (id) => setSelected(id, true),
      resolve: async (kind, ref) => matchRef(ref, await refSources[kind](networkId), kind),
      match: matchRef,
      now,
      invalidate: (topics, atMs) => cache.invalidate(topics, atMs ?? now()),
      emit,
    };
    if (timers) context.overrideTimer = (target, change) => timerOverride(context, target, change);
    return context;
  };

  const runCommand = async (cmd: RegisteredCommand, params: Record<string, unknown>, options?: ExecuteOptions): Promise<unknown> => {
    const { spec, scope } = cmd;
    const { networkId: netRef, confirm, ...rest } = params as { networkId?: string; confirm?: boolean };

    if (scope !== "app" && !spec.id.startsWith("auth.")) {
      const status = await backend.auth.status();
      if (!status.signedIn) {
        operations?.clear();
        throw new CommandError("not_signed_in", "Not signed in.");
      }
    }

    const networkId = scope === "network" ? await resolveNetwork(netRef) : ((await selectedId()) ?? null);
    const ctx = makeContext(networkId);

    if (needsConfirm(spec.effect) && confirm !== true) {
      const fallback =
        spec.effect === "destructive"
          ? `${spec.label}: this cannot be undone. Pass confirm: true to continue.`
          : `${spec.label}: this interrupts the network. Pass confirm: true to continue.`;
      const message = spec.confirmMessage ? await spec.confirmMessage(ctx, rest) : fallback;
      throw new CommandError("needs_confirm", message);
    }
    if (spec.confirmWhen && confirm !== true) {
      // A write that takes devices offline only sometimes: ask only when this run would.
      const message = await spec.confirmWhen(ctx, rest);
      if (message) throw new CommandError("needs_confirm", message);
    }

    if (spec.effect === "query") {
      const ttl = typeof spec.ttl === "function" ? spec.ttl(rest) : (spec.ttl ?? (spec.topic ? TTL[spec.topic] : 0));
      if (!spec.topic || spec.sensitive || ttl <= 0) {
        options?.onObserved?.(now());
        return spec.run(ctx, rest);
      }
      const key = `${spec.topic}|${networkId}|${spec.id}|${stableJson(rest)}`;
      return cache.get(key, spec.topic, networkId, ttl, () => spec.run(ctx, rest), options);
    }

    const result = writeInOrder(networkId, () => spec.run(ctx, rest));
    try {
      return await result;
    } finally {
      // Also after a failure: a write that timed out may still have landed.
      // Stale at once, and a read fetched while eero settles expires when it has.
      if (spec.invalidates?.length) {
        const at = now();
        cache.invalidate(spec.invalidates, at);
        cache.invalidate(spec.invalidates, at + WRITE_SETTLE_SEC * 1000);
      }
    }
  };

  return {
    backend,
    monitoring,
    operations,
    commands: () => registry.describe(),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    selectedNetworkId: () => selected ?? null,
    ...(timers ? { processTimers } : {}),
    access: accessGrant,
    async execute<R>(id: string, params?: unknown, options?: ExecuteOptions): Promise<ExecuteResult<R>> {
      const outcome = await executeOnce<R>(id, params, options);
      if (audit) {
        const effect = registry.get(id)?.spec.effect ?? null;
        // Awaited so a CLI that exits right after still has its line; a failed write never fails the command.
        const auditParams = id === "monitoring.device.set" ? undefined : params;
        await audit.append(auditEntry({ time: now(), surface, id, effect, params: auditParams, outcome })).catch(() => undefined);
      }
      return outcome;
    },
  };

  async function executeOnce<R>(id: string, params: unknown, options?: ExecuteOptions): Promise<ExecuteResult<R>> {
    const cmd = registry.get(id);
    if (!cmd) return { ok: false, error: { code: "unknown_command", message: `Unknown command "${id}".` } };

    if (limited) {
      const refused = denial(limited, await accessGrant(), cmd.spec);
      if (refused) return { ok: false, error: { code: "access_denied", message: refused } };
    }

    const parsed = cmd.schema.safeParse(params ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
      const first = issues[0];
      const message = first ? `Invalid params: ${first.path ? `${first.path}: ` : ""}${first.message}` : "Invalid params.";
      return { ok: false, error: { code: "bad_params", message, detail: { issues } } };
    }

    try {
      // While the dev tools panel inspects, its requests show this command id (a no-op otherwise).
      const result = (await withCommand(id, () => runCommand(cmd, parsed.data as Record<string, unknown>, options))) as R;
      return { ok: true, result };
    } catch (err) {
      const error = toExecuteError(err);
      if (error.code === "not_signed_in" && !(err instanceof CommandError)) {
        // The backend found the session dead: drop every cached answer.
        cache.clear();
        emit({ type: "session.changed", state: "signed_out", storage: "memory" });
      }
      return { ok: false, error };
    }
  }
}

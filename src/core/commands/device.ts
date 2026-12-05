/**
 * device commands: reads, live rates and writes (pause, resume, rename,
 * type, profile, block, unblock). Filtering, search, sort and the summary
 * are applied here, in core, so the UI, CLI and MCP share one
 * implementation. Bulk writes run one device at a time and report each. See docs/architecture/commands.md#device-commandsdevicets
 * and docs/architecture/engine.md#live-device-rates.
 */

import { z } from "zod";
import type { Backend } from "../backend";
import { BackendError, CommandError } from "../errors";
import { DEVICE_TYPE_IDS } from "../eero/map/device";
import { nameList, toCsv } from "../format";
import type * as M from "../model";
import { BURST_COOLDOWN_SEC, burstReadTimes, POLL, RATES_STALE_SEC } from "../poll";
import { recordSignals } from "../signalHistory";
import { overrideTimer, type AnyCommand, type CommandContext, defineCommand, ref } from "../spec";
import { offlineIn, unassignedIds, UNASSIGNED } from "./profile";
import { usageWindow } from "./usage";

const DAY_MS = 86_400_000;
/** eero drops offline devices after about a week; so does the list. */
const OFFLINE_KEEP_MS = 7 * DAY_MS;

const BANDS = ["2.4", "5", "6", "wired"] as const;
const CATEGORIES = ["phones_tablets", "computers", "entertainment", "smart_home", "other"] as const;
export const SORT_KEYS = ["name", "usage", "rate", "last_seen", "profile", "eero", "band", "signal", "ip", "status"] as const;
export type DeviceSortKey = (typeof SORT_KEYS)[number];
/** Each sort key's natural direction, used when `order` is left out. */
export const SORT_DEFAULT_ORDER: Record<DeviceSortKey, "asc" | "desc"> = {
  name: "asc",
  usage: "desc",
  rate: "desc",
  last_seen: "desc",
  profile: "asc",
  eero: "asc",
  band: "asc",
  signal: "desc",
  ip: "asc",
  status: "asc",
};

export const deviceListParams = z.object({
  status: z.enum(["online", "offline", "paused", "blocked"]).optional().describe("online: connected (paused included); offline: not connected and not blocked."),
  connected: z.boolean().optional(),
  paused: z.boolean().optional(),
  blocked: z.boolean().optional(),
  ssid: z.enum(["main", "guest"]).optional(),
  eero: ref("eero").optional().describe("Only devices on this eero (id or exact location)."),
  profile: ref("profile").nullable().optional().describe("A profile id or exact name; null lists devices with no profile (Unassigned)."),
  band: z.enum(BANDS).optional(),
  type: z.enum(CATEGORIES).optional().describe("Device category."),
  manufacturer: z.string().trim().min(1).optional().describe("Exact manufacturer, case-insensitive."),
  newSince: z.iso
    .datetime({ offset: true })
    .optional()
    .describe("Only devices eero announced as new (its New Device notification) at or after this ISO time."),
  search: z.string().trim().max(100).optional().describe("Matches name, hostname, manufacturer, model, MAC (with or without colons) or IP."),
  sort: z
    .enum(SORT_KEYS)
    .optional()
    .describe(
      "Default name. usage: data used in the last 24 h (the usage.breakdown day window); rate: live rate; last_seen: last active; profile: profile name; eero: the eero it is connected to; band; signal: strength; ip: IPv4 in numeric order; status: online, paused, blocked, offline. Missing values sort last in either order; ties fall back to name.",
    ),
  order: z
    .enum(["asc", "desc"])
    .optional()
    .describe("Sort direction. Default per key: name, profile, eero, band, ip and status ascending; usage, rate, last_seen and signal descending (largest or most recent first)."),
  limit: z.number().int().min(1).max(500).optional(),
  format: z.enum(["json", "csv"]).optional(),
});

type ListParams = z.output<typeof deviceListParams>;

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
const hex = (s: string) => s.toLowerCase().replace(/[^0-9a-f]/g, "");

/** Rates older than RATES_STALE_SEC read as missing, never as old numbers. */
function fresh(d: M.Device, now: number): M.Device {
  if (!d.rates) return d;
  const at = Date.parse(d.rates.at);
  return Number.isFinite(at) && now - at <= RATES_STALE_SEC * 1000 ? d : { ...d, rates: null };
}

/**
 * Drops offline devices eero would have aged out; blocked ones stay. This is
 * the device.list population, so summary.total and network.get's
 * counts.devices (the sidebar count) are the same number.
 */
export function knownDevices(devices: M.Device[], now: number): M.Device[] {
  return devices.filter((d) => {
    if (d.connected || d.blocked || !d.lastActive) return true;
    const at = Date.parse(d.lastActive);
    return !Number.isFinite(at) || now - at <= OFFLINE_KEEP_MS;
  });
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Each device's share of the whole network's current traffic (down plus up), like the eero app's live view. */
function withShares(devices: M.Device[], all: M.Device[]): M.Device[] {
  const traffic = (d: M.Device) => (d.connected && d.rates ? d.rates.downMbps + d.rates.upMbps : 0);
  const total = all.reduce((s, d) => s + traffic(d), 0);
  if (total <= 0) return devices;
  return devices.map((d) => (d.rates && d.connected ? { ...d, rates: { ...d.rates, sharePct: round1((traffic(d) / total) * 100) } } : d));
}

/** Counts per key, largest first, then by key with null last; every device counted once. */
function countBy<K extends string | null>(devices: M.Device[], key: (d: M.Device) => K): { key: K; count: number }[] {
  const counts = new Map<K, number>();
  for (const d of devices) counts.set(key(d), (counts.get(key(d)) ?? 0) + 1);
  return [...counts]
    .map(([k, count]) => ({ key: k, count }))
    .sort((a, b) => b.count - a.count || (a.key === null ? 1 : b.key === null ? -1 : a.key.localeCompare(b.key)));
}

/** eero notification category for "a new device joined". */
export const NEW_DEVICE_CATEGORY = "device.new";
/** How long one read of the New Device notifications serves every device.list call for a network. */
const ANNOUNCED_TTL_MS = 60_000;
/** Notification pages read at most, looking for a week of New Device notices. */
const ANNOUNCED_MAX_PAGES = 3;
const announcedCache = new WeakMap<object, Map<M.Id, { at: number; byDevice: Map<M.Id, number> }>>();

/**
 * When eero announced each device as new (its newest `device.new` notification
 * per device, epoch ms), reading pages until they reach a week back. Cached a
 * minute per network, since device.list runs often with different filters. A
 * failed read gives none, so the device list still loads.
 */
async function announcedDevices(ctx: CommandContext): Promise<Map<M.Id, number>> {
  let perNet = announcedCache.get(ctx.backend);
  if (!perNet) announcedCache.set(ctx.backend, (perNet = new Map()));
  const now = ctx.now();
  const hit = perNet.get(ctx.net);
  if (hit && now - hit.at < ANNOUNCED_TTL_MS) return hit.byDevice;
  const byDevice = new Map<M.Id, number>();
  try {
    let cursor: string | null = null;
    for (let page = 0; page < ANNOUNCED_MAX_PAGES; page++) {
      const chunk = await ctx.backend.notifications.list(ctx.net, cursor);
      let oldest = Infinity;
      for (const n of chunk.notifications) {
        const at = Date.parse(n.at);
        if (Number.isFinite(at)) oldest = Math.min(oldest, at);
        const id = n.refs.deviceId;
        if (n.category === NEW_DEVICE_CATEGORY && id && Number.isFinite(at) && at > (byDevice.get(id) ?? -Infinity)) byDevice.set(id, at);
      }
      cursor = chunk.nextCursor;
      if (!cursor || oldest < now - 7 * DAY_MS) break;
    }
  } catch {
    return hit?.byDevice ?? byDevice;
  }
  perNet.set(ctx.net, { at: now, byDevice });
  return byDevice;
}

export function summarize(devices: M.Device[], now: number, announced: ReadonlyMap<M.Id, number> = new Map()): M.DeviceSummary {
  const byBand = Object.fromEntries(BANDS.map((b) => [b, 0])) as Record<M.Band, number>;
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<M.DeviceCategory, number>;
  const bandRates = Object.fromEntries(BANDS.map((b) => [b, { down: 0, up: 0 }])) as Record<M.Band, { down: number; up: number }>;
  let down = 0;
  let up = 0;
  let active = 0;
  let latest: number | null = null;
  for (const d of devices) {
    byCategory[d.category] = (byCategory[d.category] ?? 0) + 1;
    if (d.connected && d.band) byBand[d.band] += 1;
    if (d.rates) {
      down += d.rates.downMbps;
      up += d.rates.upMbps;
      if (d.connected && d.band) {
        bandRates[d.band].down += d.rates.downMbps;
        bandRates[d.band].up += d.rates.upMbps;
      }
      if (d.rates.downMbps + d.rates.upMbps > 0) active++;
      const at = Date.parse(d.rates.at);
      if (Number.isFinite(at)) latest = Math.max(latest ?? at, at);
    }
  }
  // New this week comes from eero's own New Device notifications, not `first_active`, which restarts
  // whenever a device rejoins after a while away (or the eeros restart), so old devices looked new.
  const ids = new Set(devices.map((d) => d.id));
  const fresh = [...announced].filter(([id, at]) => ids.has(id) && now - at <= 7 * DAY_MS).sort((a, b) => b[1] - a[1]);
  const newThisWeek = fresh.map(([id]) => id);
  const newestAt = fresh[0] ? new Date(fresh[0][1]).toISOString() : null;
  return {
    total: devices.length,
    online: devices.filter((d) => d.connected).length,
    offline: devices.filter((d) => !d.connected && !d.blocked).length,
    paused: devices.filter((d) => d.paused).length,
    blocked: devices.filter((d) => d.blocked).length,
    byBand,
    byCategory,
    byEero: countBy(devices, (d) => d.eeroId).map(({ key, count }) => ({ eeroId: key, count })),
    byProfile: countBy(devices, (d) => d.profileId).map(({ key, count }) => ({ profileId: key, count })),
    byManufacturer: countBy(devices, (d) => d.manufacturer?.trim() || null).map(({ key, count }) => ({ manufacturer: key, count })),
    newThisWeek,
    newestAt,
    rates: latest === null ? null : { downMbps: round1(down), upMbps: round1(up), active, at: new Date(latest).toISOString(), ...bandShares(byBand, bandRates) },
  };
}

/**
 * Per-band rate totals and shares of all traffic and of connected devices,
 * plus the Wi-Fi band carrying the most traffic (wired is left out of the
 * pick: the insight line is about how Wi-Fi bands share the load).
 */
function bandShares(counts: Record<M.Band, number>, rates: Record<M.Band, { down: number; up: number }>): Pick<M.DeviceRateTotals, "byBand" | "topBand"> {
  const traffic = BANDS.reduce((s, b) => s + rates[b].down + rates[b].up, 0);
  const connected = BANDS.reduce((s, b) => s + counts[b], 0);
  const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 1000) / 10 : null);
  let topBand: M.DeviceRateTotals["topBand"] = null;
  for (const b of BANDS) {
    if (b === "wired") continue;
    const t = rates[b].down + rates[b].up;
    if (t > 0 && (topBand === null || t > rates[topBand].down + rates[topBand].up)) topBand = b;
  }
  const byBand = Object.fromEntries(
    BANDS.map((b) => [b, { downMbps: round1(rates[b].down), upMbps: round1(rates[b].up), trafficPct: pct(rates[b].down + rates[b].up, traffic), devicePct: pct(counts[b], connected) }]),
  ) as M.DeviceRateTotals["byBand"];
  return { byBand, topBand };
}

function matchesSearch(d: M.Device, q: string): boolean {
  const want = norm(q);
  if (!want) return true;
  if ([d.name, d.nickname, d.hostname, d.manufacturer, d.model, d.mac, d.ipv4, ...d.ipv6].some((v) => norm(v).includes(want))) return true;
  // A MAC typed with other separators, or none: "0a1b2c", "0a-1b-2c".
  return /^[0-9a-f:\-.]+$/.test(want) && hex(want).length >= 4 && hex(d.mac).includes(hex(want));
}

async function filter(ctx: CommandContext, devices: M.Device[], p: ListParams, announced: ReadonlyMap<M.Id, number>): Promise<M.Device[]> {
  const eeroId = p.eero === undefined ? undefined : await ctx.resolve("eero", p.eero);
  const profileId = p.profile === undefined ? undefined : p.profile === null ? null : await ctx.resolve("profile", p.profile);
  const since = p.newSince ? Date.parse(p.newSince) : null;
  return devices.filter((d) => {
    if (p.status === "online" && !d.connected) return false;
    if (p.status === "offline" && (d.connected || d.blocked)) return false;
    if (p.status === "paused" && !d.paused) return false;
    if (p.status === "blocked" && !d.blocked) return false;
    if (p.connected !== undefined && d.connected !== p.connected) return false;
    if (p.paused !== undefined && d.paused !== p.paused) return false;
    if (p.blocked !== undefined && d.blocked !== p.blocked) return false;
    if (p.ssid && d.ssid !== p.ssid) return false;
    if (eeroId !== undefined && d.eeroId !== eeroId) return false;
    if (profileId !== undefined && d.profileId !== profileId) return false;
    if (p.band && d.band !== p.band) return false;
    if (p.type && d.category !== p.type) return false;
    if (p.manufacturer && norm(d.manufacturer) !== norm(p.manufacturer)) return false;
    if (since !== null && !((announced.get(d.id) ?? -Infinity) >= since)) return false;
    if (p.search && !matchesSearch(d, p.search)) return false;
    return true;
  });
}

const byName = (a: M.Device, b: M.Device) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id);

/** Bytes per device over the same day window as usage.breakdown, for sort "usage". */
async function usageByDevice(ctx: CommandContext): Promise<Map<M.Id, number>> {
  const tz = (await ctx.backend.network.get(ctx.net)).timezone ?? "UTC";
  const w = usageWindow("day", undefined, ctx.now(), tz);
  const b = await ctx.backend.usage.breakdown(ctx.net, { by: "device", range: "day", from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() });
  return new Map(b.rows.flatMap((r) => (r.id ? [[r.id, r.down + r.up] as const] : [])));
}

type SortValue = number | string | number[] | null;

/** "192.168.4.20" as one number, so .9 sorts before .10. */
function ipNumber(ip: string | null): number | null {
  const parts = ip?.split(".").map(Number);
  if (!parts || parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts.reduce((acc, n) => acc * 256 + n, 0);
}

const STATUS_ORDER = { online: 0, paused: 1, blocked: 2, offline: 3 } as const;
const BAND_ORDER: Record<M.Band, number> = { "2.4": 0, "5": 1, "6": 2, wired: 3 };
/** Not live: offline or blocked. Band and signal read as missing, as the table shows them. */
const notLive = (d: M.Device) => !d.connected || d.blocked;

/**
 * Sort "rate" as [tier, value]: online devices by their live rate (0 while
 * Live is off, so they tie and fall back to name), then paused, then offline
 * by when they were last seen, then blocked. Every device has a value, so the
 * opposite order is the exact reverse: offline oldest first, fastest last.
 */
export function rateSortValue(d: M.Device): number[] {
  const seen = d.lastActive ? Date.parse(d.lastActive) : Number.NaN;
  const lastSeen = Number.isFinite(seen) ? seen : 0;
  if (d.blocked) return [0, lastSeen];
  if (!d.connected) return [1, lastSeen];
  if (d.paused) return [2, 0];
  return [3, d.rates ? d.rates.downMbps + d.rates.upMbps : 0];
}

/** The value each key sorts by; null is missing and always sorts last. */
async function sortValue(ctx: CommandContext, by: DeviceSortKey): Promise<(d: M.Device) => SortValue> {
  switch (by) {
    case "name":
      return () => null;
    case "rate":
      return rateSortValue;
    case "last_seen":
      return (d) => (d.connected ? Number.POSITIVE_INFINITY : d.lastActive && Number.isFinite(Date.parse(d.lastActive)) ? Date.parse(d.lastActive) : null);
    case "usage": {
      const used = await usageByDevice(ctx);
      return (d) => used.get(d.id) || null;
    }
    case "profile": {
      // No profiles readable (bridge mode, an error): sort by id rather than fail the list.
      const profiles = await ctx.backend.profile.list(ctx.net).catch(() => []);
      const names = new Map(profiles.map((p) => [p.id, p.name]));
      return (d) => (d.profileId ? (names.get(d.profileId) ?? d.profileId) : null);
    }
    case "eero": {
      const names = await eeroNames(ctx);
      return (d) => (d.eeroId ? (names.get(d.eeroId) ?? d.eeroId) : null);
    }
    case "band":
      return (d) => (notLive(d) || !d.band ? null : BAND_ORDER[d.band]);
    case "signal":
      // Bars as the table shows them, then dBm within the same bars.
      return (d) => (notLive(d) || d.band === "wired" || d.signal?.bars == null ? null : d.signal.bars * 1000 + 200 + (d.signal.dbm ?? -200));
    case "ip":
      return (d) => ipNumber(d.ipv4);
    case "status":
      return (d) => STATUS_ORDER[d.blocked ? "blocked" : !d.connected ? "offline" : d.paused ? "paused" : "online"];
  }
}

function compareValues(a: number | string | number[], b: number | string | number[]): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return a.length - b.length;
  }
  return typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), "en", { sensitivity: "base" });
}

async function sort(ctx: CommandContext, devices: M.Device[], by: DeviceSortKey = "name", order?: "asc" | "desc"): Promise<M.Device[]> {
  const dir = (order ?? SORT_DEFAULT_ORDER[by]) === "asc" ? 1 : -1;
  if (by === "name") return [...devices].sort((a, b) => dir * byName(a, b));
  const value = await sortValue(ctx, by);
  const keyed = devices.map((d) => ({ d, v: value(d) }));
  keyed.sort((a, b) => {
    if (a.v === null || b.v === null) return a.v === b.v ? byName(a.d, b.d) : a.v === null ? 1 : -1;
    return dir * compareValues(a.v, b.v) || byName(a.d, b.d);
  });
  return keyed.map((k) => k.d);
}

/**
 * eero's own Unassigned group is a profile flagged `default` that the
 * backend's profile list leaves out (eero/backend/profile.ts). On a real
 * network every device without a person's profile points at it, so a
 * profile id the list does not have means Unassigned: `profileId: null`.
 * The same rule as profile.list's Unassigned summary. No profiles readable
 * (bridge mode, an error): the devices are returned as they are.
 */
async function withUnassigned<T extends Pick<M.Device, "profileId">>(ctx: CommandContext, devices: T[]): Promise<T[]> {
  if (!devices.some((d) => d.profileId)) return devices;
  let listed: Set<M.Id>;
  try {
    listed = new Set((await ctx.backend.profile.list(ctx.net)).map((p) => p.id));
  } catch {
    return devices;
  }
  return devices.map((d) => (d.profileId && !listed.has(d.profileId) ? { ...d, profileId: null } : d));
}

/** eero names by id; the list includes eero Built-in devices (Echos), which devices connected through one name as their eero. */
async function eeroNames(ctx: CommandContext): Promise<Map<M.Id, string>> {
  return new Map((await ctx.backend.eero.list(ctx.net)).map((e) => [e.id, e.location]));
}

const statusLabel = (d: M.Device) => (d.blocked ? "Blocked" : d.paused ? "Paused" : d.connected ? "Online" : "Offline");
const bandLabel = (b: M.Band | null) => (b === null ? null : b === "wired" ? "Wired" : `${b} GHz`);

async function toDeviceCsv(ctx: CommandContext, devices: M.Device[]): Promise<string> {
  const [eeroName, profiles] = await Promise.all([eeroNames(ctx), ctx.backend.profile.list(ctx.net)]);
  const profileName = new Map(profiles.map((p) => [p.id, p.name]));
  return toCsv(devices, [
    { header: "Name", value: (d) => d.name },
    { header: "Status", value: statusLabel },
    { header: "Connected to", value: (d) => (d.eeroId ? (eeroName.get(d.eeroId) ?? d.eeroId) : null) },
    { header: "Band", value: (d) => bandLabel(d.band) },
    { header: "Network", value: (d) => d.ssid },
    { header: "IP", value: (d) => d.ipv4 },
    { header: "MAC", value: (d) => d.mac },
    { header: "Profile", value: (d) => (d.profileId ? (profileName.get(d.profileId) ?? d.profileId) : "Unassigned") },
    { header: "Manufacturer", value: (d) => d.manufacturer },
    { header: "Model", value: (d) => d.model },
    { header: "Category", value: (d) => d.category },
    { header: "Down Mbps", value: (d) => d.rates?.downMbps },
    { header: "Up Mbps", value: (d) => d.rates?.upMbps },
    { header: "Last active", value: (d) => d.lastActive },
    { header: "Active since", value: (d) => d.firstSeen },
  ]);
}

// ---------------------------------------------------------------------------
// Burst reporter: once a minute per network, remembered per backend.

type Burst = { requestedAt: number; nextBurstAt: M.Iso };
const bursts = new WeakMap<Backend, Map<M.Id, Burst>>();

async function refreshRates(ctx: CommandContext): Promise<M.BurstResult> {
  let perNet = bursts.get(ctx.backend);
  if (!perNet) bursts.set(ctx.backend, (perNet = new Map()));
  const now = ctx.now();
  const last = perNet.get(ctx.net);
  // eero allows one burst per minute; inside it, answer the pending one without calling eero.
  if (last && now - last.requestedAt < BURST_COOLDOWN_SEC * 1000) return { nextBurstAt: last.nextBurstAt };
  const result = await ctx.backend.device.requestBurst(ctx.net);
  perNet.set(ctx.net, { requestedAt: now, nextBurstAt: result.nextBurstAt });
  const due = Date.parse(result.nextBurstAt);
  // Cached device reads go stale once the fresh rates are in, and again at each live read after that.
  for (const at of burstReadTimes(Number.isFinite(due) ? due : now)) ctx.invalidate(["devices"], at);
  return { nextBurstAt: result.nextBurstAt };
}

// ---------------------------------------------------------------------------
// Writes.

/** One device or several (1 to 50): ids or exact names. */
const devicesParam = z
  .union([ref("device"), z.array(ref("device")).min(1).max(50)])
  .describe("A device id or exact name (case-insensitive), or a list of them (1 to 50).");

/** The devices a pause or block names in its needs_confirm message, by display name. */
async function deviceNames(ctx: CommandContext, refs: string | string[]): Promise<string[]> {
  const ids = [...new Set(await Promise.all((Array.isArray(refs) ? refs : [refs]).map((r) => ctx.resolve("device", r))))];
  const devices = await ctx.backend.device.list(ctx.net);
  return ids.map((id) => devices.find((d) => d.id === id)?.name ?? id);
}

const networkLabel = async (ctx: CommandContext) => (await ctx.backend.network.get(ctx.net).catch(() => null))?.name ?? "the network";

/** What a device write changes: the device, the sidebar counts, profile membership. */
const DEVICE_WRITE_TOPICS = ["devices", "network", "profiles"] as const;

/**
 * Resolves every ref first (an unknown one fails the whole call with
 * bad_params before anything is sent), then runs `change` one device at a
 * time. A device that fails is reported in `failed`; when every device
 * fails, the first error is the command's error. Sign-in and rate limits
 * stop the run: the rest are reported with the same error. Each failure
 * carries the device's display name, read once (only when something fails)
 * from the device list; null when that read fails too or the run was stopped
 * by sign-in or a rate limit, so nothing more is sent.
 */
async function eachDevice(ctx: CommandContext, refs: string | string[], change: (id: M.Id) => Promise<M.Device>): Promise<M.DeviceBulkResult> {
  const list = [...new Set(Array.isArray(refs) ? refs : [refs])];
  const ids: M.Id[] = [];
  for (const r of list) ids.push(await ctx.resolve("device", r));
  const unique = [...new Set(ids)];
  const devices: M.Device[] = [];
  const failed: M.DeviceWriteFailure[] = [];
  let stop: BackendError | CommandError | null = null;
  let first: unknown = null;
  for (const id of unique) {
    const asGiven = list[ids.indexOf(id)] ?? id;
    if (stop) {
      failed.push({ device: asGiven, id, name: null, code: stop.code, message: stop.message });
      continue;
    }
    try {
      devices.push(await change(id));
    } catch (err) {
      if (!(err instanceof BackendError || err instanceof CommandError)) throw err;
      first ??= err;
      if (err.code === "not_signed_in" || err.code === "rate_limited") stop = err;
      failed.push({ device: asGiven, id, name: null, code: err.code, message: err.message });
    }
  }
  if (devices.length === 0 && first) throw first;
  return { devices: await withUnassigned(ctx, devices), failed: stop ? failed : await withNames(ctx, failed) };
}

/** Fills `failed[].name` from one device list read; leaves null if that read fails. */
async function withNames(ctx: CommandContext, failed: M.DeviceWriteFailure[]): Promise<M.DeviceWriteFailure[]> {
  if (failed.length === 0) return failed;
  let names: Map<M.Id, string>;
  try {
    names = new Map((await ctx.backend.device.list(ctx.net)).map((d) => [d.id, d.name]));
  } catch {
    return failed;
  }
  return failed.map((f) => ({ ...f, name: (f.id && names.get(f.id)) ?? null }));
}

/** The profile param: a person's profile, or null for Unassigned (eero's default profile). */
const profileParam = ref("profile").nullable().describe("A profile id or exact name; null moves the devices to Unassigned (eero's default profile).");

// ---------------------------------------------------------------------------

export const commands: AnyCommand[] = [
  defineCommand({
    id: "device.list",
    label: "Devices",
    description:
      "Lists devices with filters, search and sort, plus a summary of the whole network (counts by status, band and category, devices new this week from eero's New Device notifications, live rate totals). Offline devices older than 7 days are left out.",
    icon: "laptop",
    effect: "query",
    topic: "devices",
    poll: POLL.devices,
    params: deviceListParams,
    run: async (ctx, p): Promise<M.DeviceList | string> => {
      const now = ctx.now();
      const listed = await ctx.backend.device.list(ctx.net);
      // Every read of the list is a sample for the Signal page's history (wifi.history).
      recordSignals(ctx, listed);
      const all = (await withUnassigned(ctx, knownDevices(listed, now))).map((d) => fresh(d, now));
      const announced = await announcedDevices(ctx);
      let devices = await sort(ctx, await filter(ctx, all, p, announced), p.sort, p.order);
      if (p.limit) devices = devices.slice(0, p.limit);
      if (p.format === "csv") return toDeviceCsv(ctx, devices);
      return { devices: withShares(devices, all), summary: summarize(all, now, announced) };
    },
  }),

  defineCommand({
    id: "device.get",
    label: "Device",
    description: "One device with connection details (eero, band, signal, link rates), its profile and its IP reservation.",
    icon: "laptop",
    effect: "query",
    topic: "devices",
    poll: POLL.devices,
    params: z.object({ device: ref("device") }),
    run: async (ctx, p): Promise<M.Device> => {
      const [d] = await withUnassigned(ctx, [await ctx.backend.device.get(ctx.net, await ctx.resolve("device", p.device))]);
      return fresh(d as M.Device, ctx.now());
    },
  }),

  defineCommand({
    id: "device.rates.refresh",
    label: "Refresh live rates",
    description:
      "Asks eero for fresh per-device rates (about 12 s later device.list has them). At most once a minute per network; a second call inside the minute returns the pending time without calling eero.",
    icon: "activity",
    effect: "write",
    gate: { area: "devices" },
    poll: POLL.rates,
    params: z.object({}),
    run: (ctx): Promise<M.BurstResult> => refreshRates(ctx),
  }),

  defineCommand({
    id: "device.pause",
    label: "Pause device",
    description: "Pauses internet for one or more devices. They stay connected to Wi-Fi but go offline until resumed. Undo with device.resume.",
    icon: "pause",
    effect: "disruptive",
    gate: { area: "devices", bridgeOff: true },
    invalidates: [...DEVICE_WRITE_TOPICS],
    params: z.object({ devices: devicesParam }),
    async confirmMessage(ctx, p) {
      const names = await deviceNames(ctx, p.devices);
      return `${nameList(names)} ${names.length === 1 ? "loses" : "lose"} internet until resumed. ${names.length === 1 ? "It stays" : "They stay"} connected to Wi-Fi.`;
    },
    run: (ctx, p) => eachDevice(ctx, p.devices, (id) => overrideTimer(ctx, { kind: "device", id }, () => ctx.backend.device.setPaused(ctx.net, id, true))),
  }),

  defineCommand({
    id: "device.resume",
    label: "Resume device",
    description: "Resumes internet for one or more paused devices.",
    icon: "play",
    effect: "write",
    gate: { area: "devices", bridgeOff: true },
    invalidates: [...DEVICE_WRITE_TOPICS],
    params: z.object({ devices: devicesParam }),
    run: (ctx, p) => eachDevice(ctx, p.devices, (id) => overrideTimer(ctx, { kind: "device", id }, () => ctx.backend.device.setPaused(ctx.net, id, false))),
  }),

  defineCommand({
    id: "device.rename",
    label: "Rename device",
    description: "Sets a device's nickname, shown in Mesh UI and the eero app. An empty nickname clears it, so the device follows its own name again.",
    icon: "pencil",
    effect: "write",
    gate: { area: "devices" },
    invalidates: [...DEVICE_WRITE_TOPICS, "usage"],
    params: z.object({
      device: ref("device"),
      nickname: z.string().trim().max(32).describe("Up to 32 characters; empty clears the nickname."),
    }),
    run: async (ctx, p): Promise<M.Device> => {
      const id = await ctx.resolve("device", p.device);
      const [d] = await withUnassigned(ctx, [await ctx.backend.device.rename(ctx.net, id, p.nickname === "" ? null : p.nickname)]);
      return d as M.Device;
    },
  }),

  defineCommand({
    id: "device.type.set",
    label: "Set device type",
    description: "Sets a device's type (its icon and category), one of eero's device_type values.",
    icon: "shapes",
    effect: "write",
    gate: { area: "devices" },
    invalidates: [...DEVICE_WRITE_TOPICS],
    params: z.object({ device: ref("device"), type: z.enum(DEVICE_TYPE_IDS).describe("eero device_type.") }),
    run: async (ctx, p): Promise<M.Device> => {
      const id = await ctx.resolve("device", p.device);
      const [d] = await withUnassigned(ctx, [await ctx.backend.device.setType(ctx.net, id, p.type)]);
      return d as M.Device;
    },
  }),

  defineCommand({
    id: "device.profile.set",
    label: "Change profile",
    description: "Moves one or more devices to a profile, or to Unassigned with profile null. A paused profile pauses the devices that join it.",
    icon: "users",
    effect: "write",
    gate: { area: "devices", bridgeOff: true },
    invalidates: [...DEVICE_WRITE_TOPICS, "usage"],
    params: z.object({ devices: devicesParam, profile: profileParam }),
    // Moving a device into a paused profile (or a scheduled pause on now) takes it offline.
    async confirmWhen(ctx, p) {
      const target = p.profile === null ? UNASSIGNED : await ctx.resolve("profile", p.profile);
      const why = await offlineIn(ctx, target);
      if (!why) return null;
      const ids = [...new Set(await Promise.all((Array.isArray(p.devices) ? p.devices : [p.devices]).map((r) => ctx.resolve("device", r))))];
      const devices = await ctx.backend.device.list(ctx.net);
      const already = target === UNASSIGNED ? new Set(await unassignedIds(ctx)) : new Set(devices.filter((d) => d.profileId === target).map((d) => d.id));
      const moving = devices.filter((d) => ids.includes(d.id) && !already.has(d.id) && !d.paused && !d.blocked);
      if (moving.length === 0) return null;
      const names = moving.map((d) => d.name);
      return `${why.reason}, so ${nameList(names)} ${names.length === 1 ? "loses" : "lose"} internet ${why.until}.`;
    },
    run: async (ctx, p) => {
      const profile = p.profile === null ? null : await ctx.resolve("profile", p.profile);
      return eachDevice(ctx, p.devices, (id) => ctx.backend.device.setProfile(ctx.net, id, profile));
    },
  }),

  defineCommand({
    id: "device.block",
    label: "Block device",
    description: "Blocks one or more devices: they are disconnected from every eero and cannot rejoin until unblocked. Undo with device.unblock.",
    icon: "ban",
    effect: "disruptive",
    gate: { area: "devices", bridgeOff: true, capability: "device_blacklist" },
    invalidates: [...DEVICE_WRITE_TOPICS],
    params: z.object({ devices: devicesParam }),
    async confirmMessage(ctx, p) {
      const [names, network] = await Promise.all([deviceNames(ctx, p.devices), networkLabel(ctx)]);
      return `${nameList(names)} ${names.length === 1 ? "is" : "are"} disconnected from every eero and can't rejoin ${network} until unblocked.`;
    },
    run: (ctx, p) => eachDevice(ctx, p.devices, (id) => ctx.backend.device.setBlocked(ctx.net, id, true)),
  }),

  defineCommand({
    id: "device.unblock",
    label: "Unblock device",
    description: "Unblocks one or more devices so they can rejoin the network.",
    icon: "circle-check",
    effect: "write",
    gate: { area: "devices", bridgeOff: true, capability: "device_blacklist" },
    invalidates: [...DEVICE_WRITE_TOPICS],
    params: z.object({ devices: devicesParam }),
    run: (ctx, p) => eachDevice(ctx, p.devices, (id) => ctx.backend.device.setBlocked(ctx.net, id, false)),
  }),
];

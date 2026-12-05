import { isIPv4 } from "node:net";
import { z } from "zod";
import { exportDomainList } from "../domainLists";
import type { PlusProfilePolicy } from "../plus";
import type { Device, Profile, Routing } from "../model";

const dayNames = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const;
const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const profileName = z.string().trim().min(1).max(32).refine((name) => name.toLowerCase() !== "unassigned");
const scheduleName = z.string().trim().min(1).max(32);
const description = z.string().trim().max(64);

export function normalMac(raw: string): string | null {
  const mac = raw.trim();
  if (!/^[0-9a-f]{2}([:-]?)[0-9a-f]{2}(\1[0-9a-f]{2}){4}$/i.test(mac)) return null;
  return mac.toLowerCase().replace(/[:-]/g, "").match(/../g)?.join(":") ?? null;
}

const macAddress = z.string().transform((text, ctx) => {
  const mac = normalMac(text);
  if (mac !== null) return mac;
  ctx.addIssue({ code: "custom", message: "Expected a MAC address" });
  return z.NEVER;
});

export function portBounds(raw: string): [number, number] | null {
  const match = /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5})\s*)?$/.exec(raw);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  return start >= 1 && end >= start && end <= 65535 ? [start, end] : null;
}

const ports = z.string().transform((text, ctx) => {
  const bounds = portBounds(text);
  if (bounds) return bounds[0] === bounds[1] ? String(bounds[0]) : bounds.join("-");
  ctx.addIssue({ code: "custom", message: "Expected a port or ascending port range from 1 to 65535" });
  return z.NEVER;
});

const reservation = z.strictObject({
  kind: z.literal("reservation"),
  deviceMac: macAddress,
  ip: z.string().refine(isIPv4),
  description,
});
const forward = z.strictObject({
  kind: z.literal("forward"),
  deviceMac: macAddress.nullable(),
  externalPort: ports,
  internalPort: ports,
  protocol: z.enum(["tcp", "udp", "both"]),
  description,
  enabled: z.boolean(),
});
const profile = z.strictObject({
  kind: z.literal("profile"),
  name: profileName,
});
const schedule = z.strictObject({
  kind: z.literal("schedule"),
  profileName,
  name: scheduleName,
  days: z.array(z.enum(dayNames)).min(1).max(7).transform((days) => dayNames.filter((day) => days.includes(day))),
  start: clockTime,
  end: clockTime,
  enabled: z.boolean(),
});
const profileMember = z.strictObject({
  kind: z.literal("profile_member"),
  profileName,
  deviceMac: macAddress,
});
const blockedDevice = z.strictObject({
  kind: z.literal("blocked_device"),
  deviceMac: macAddress,
});
const domainEntry = z.strictObject({
  kind: z.literal("domain_entry"),
  profileName,
  list: z.enum(["allow", "block"]),
  domain: z.string().max(1024).transform((text, ctx) => {
    const domain = exportDomainList([text]);
    if (domain) return domain;
    ctx.addIssue({ code: "custom", message: "Expected a plain domain." });
    return z.NEVER;
  }),
});
const history = z.strictObject({
  kind: z.literal("history"),
  at: z.iso.datetime({ offset: true }),
});

const recoveryItemSchema = z.discriminatedUnion("kind", [reservation, forward, profile, schedule, profileMember, blockedDevice, domainEntry, history])
  .superRefine((item, ctx) => {
    if (item.kind === "schedule" && item.start === item.end) {
      ctx.addIssue({ code: "custom", path: ["end"], message: "End must differ from start" });
    }
    if (item.kind === "forward") {
      const external = portBounds(item.externalPort);
      const internal = portBounds(item.internalPort);
      if (external && internal && external[1] - external[0] !== internal[1] - internal[0]) {
        ctx.addIssue({ code: "custom", path: ["internalPort"], message: "The internal and external ranges must be the same size" });
      }
    }
  });

/** Strict across all nested variants. Provider payloads and raw history never belong in a snapshot. */
export const recoverySnapshotSchema = z.strictObject({
  version: z.literal(1),
  items: z.array(recoveryItemSchema).max(5_000),
});

export type RecoveryItem = z.infer<typeof recoveryItemSchema>;
export type RecoverySnapshot = z.infer<typeof recoverySnapshotSchema>;
const recoveryKindSchema = z.enum(["reservation", "forward", "profile", "schedule", "domain_entry"]);
export type RecoveryKind = z.infer<typeof recoveryKindSchema>;

export const recoveryObservationSchema = z.strictObject({
  snapshot: recoverySnapshotSchema,
  coveredKinds: z.array(recoveryKindSchema).max(recoveryKindSchema.options.length),
});
export type RecoveryObservation = z.infer<typeof recoveryObservationSchema>;
export type RecoveryState = {
  /** Stable identity of the destination, including backend/account scope when available. */
  target: string;
  devices: (Pick<Device, "id" | "mac" | "ipv4" | "ssid"> & Partial<Pick<Device, "connected" | "blocked">>)[];
  routing: Pick<Routing, "reservations" | "forwards" | "lan">;
  profiles: Profile[];
  domainPolicies?: ReadonlyMap<string, Pick<PlusProfilePolicy, "allow" | "block">>;
  capabilities: Partial<Record<RecoveryKind | "forwardRange", "supported" | "unsupported" | "unknown">>;
  /** Groups for which the reader can attest that the input is complete. */
  completeReads?: readonly RecoveryKind[];
  /** Opt-in timestamps supplied by the caller from local history. */
  history?: { at: string }[];
};

export function exportSnapshot(state: RecoveryState): RecoverySnapshot {
  return observeRecoverySnapshot(state).snapshot;
}

export function observeRecoverySnapshot(state: RecoveryState): RecoveryObservation {
  const covered = new Set(state.completeReads);
  const items: RecoveryItem[] = [];
  const add = (candidate: { kind: RecoveryItem["kind"]; [key: string]: unknown }) => {
    const result = recoveryItemSchema.safeParse(candidate);
    if (result.success) {
      items.push(result.data);
      return;
    }
    switch (candidate.kind) {
      case "reservation": covered.delete("reservation"); break;
      case "forward": covered.delete("forward"); break;
      case "profile":
        covered.delete("profile");
        covered.delete("schedule");
        covered.delete("domain_entry");
        break;
      case "schedule": covered.delete("schedule"); break;
      case "domain_entry": covered.delete("domain_entry"); break;
    }
  };

  const devicesById = new Map(state.devices.map((device) => [device.id, device]));
  const reservationsByIp = new Map<string, typeof state.routing.reservations>();
  for (const row of state.routing.reservations) {
    const matching = reservationsByIp.get(row.ip) ?? [];
    matching.push(row);
    reservationsByIp.set(row.ip, matching);
    add({ kind: "reservation", deviceMac: row.mac, ip: row.ip, description: row.name });
  }
  for (const row of state.routing.forwards) {
    const matches = reservationsByIp.get(row.ip);
    const reservationMac = matches?.length === 1 ? normalMac(matches[0]!.mac) : null;
    const device = row.deviceId === null ? undefined : devicesById.get(row.deviceId);
    const deviceMac = device ? normalMac(device.mac) : reservationMac;
    if (deviceMac === null || deviceMac !== reservationMac) covered.delete("forward");
    add({
      kind: "forward",
      deviceMac: deviceMac === reservationMac ? deviceMac : null,
      externalPort: row.externalPort,
      internalPort: row.internalPort,
      protocol: row.protocol,
      description: row.name,
      enabled: row.enabled,
    });
  }
  for (const row of state.profiles) {
    add({ kind: "profile", name: row.name });
    for (const memberId of row.deviceIds) {
      add({ kind: "profile_member", profileName: row.name, deviceMac: devicesById.get(memberId)?.mac });
    }
    const lists = state.domainPolicies?.get(row.id);
    if (!lists) covered.delete("domain_entry");
    if (lists) {
      for (const list of ["allow", "block"] as const) {
        for (const domain of lists[list]) add({ kind: "domain_entry", profileName: row.name, list, domain });
      }
    }
    for (const s of row.schedules) {
      add({ kind: "schedule", profileName: row.name, name: s.name, days: s.days, start: s.start, end: s.end, enabled: s.enabled });
    }
  }
  for (const device of state.devices) {
    if (device.blocked === true) add({ kind: "blocked_device", deviceMac: device.mac });
  }
  for (const entry of state.history ?? []) add({ kind: "history", at: entry.at });

  return recoveryObservationSchema.parse({
    snapshot: { version: 1, items },
    coveredKinds: recoveryKindSchema.options.filter((kind) => covered.has(kind)),
  });
}

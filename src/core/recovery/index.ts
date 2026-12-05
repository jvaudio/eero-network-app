import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { z } from "zod";
import type { ForwardInput, ProfileInput, ReservationInput } from "../backend";
import type { PlusDomainList } from "../plus";
import type { Protocol, ScheduleInput } from "../model";
import { CommandError } from "../errors";
import {
  normalMac,
  portBounds,
  recoverySnapshotSchema,
  type RecoveryItem,
  type RecoveryKind,
  type RecoverySnapshot,
  type RecoveryState,
} from "./snapshot";

export {
  exportSnapshot,
  observeRecoverySnapshot,
  recoveryObservationSchema,
  recoverySnapshotSchema,
  type RecoveryItem,
  type RecoveryKind,
  type RecoveryObservation,
  type RecoverySnapshot,
  type RecoveryState,
} from "./snapshot";

export type RecoveryOperation =
  | { kind: "reservation"; input: ReservationInput }
  | { kind: "forward"; input: ForwardInput }
  | { kind: "profile"; input: ProfileInput }
  | { kind: "schedule"; profileId: string; input: ScheduleInput }
  | { kind: "domain_entry"; profileId: string; list: PlusDomainList; domain: string };

export type RecoveryAdapter = {
  /** Obtain uncached destination configuration and current capability decisions. */
  read(): Promise<RecoveryState>;
  /** Perform only the requested add. The return value never serves as verification. */
  add(operation: RecoveryOperation): Promise<unknown>;
};

export type RestoreRow = {
  key: string;
  item: RecoveryItem;
  status: "add" | "present" | "conflict" | "missing_reference" | "unsupported" | "reference_only";
  reason?: string;
  requires?: string[];
};
export type RestorePreview = { target: string; previewToken: string; rows: RestoreRow[] };
export type RestoreResult = {
  target: string;
  rows: {
    key: string;
    status: "applied" | "already_present" | "skipped" | "unverified" | "pending";
    reason?: string;
  }[];
};

export const restoreApplyInputSchema = z.strictObject({
  selected: z.array(z.string().min(1).max(512)).min(1).max(5_000),
  previewToken: z.string().regex(/^[0-9a-f]{64}$/),
  confirm: z.boolean(),
});

type PlannedRow = RestoreRow & { operation?: RecoveryOperation };
const inProgress = new Set<string>();

const labelKey = (name: string) => name.trim().toLowerCase();
const rowKey = (...parts: (string | null)[]) => JSON.stringify(parts);

export function recoveryItemIdentity(item: RecoveryItem): string {
  switch (item.kind) {
    case "reservation": return rowKey(item.kind, item.deviceMac);
    case "forward": return rowKey(item.kind, item.protocol, item.externalPort);
    case "profile": return rowKey(item.kind, labelKey(item.name));
    case "schedule": return rowKey(item.kind, labelKey(item.profileName), labelKey(item.name));
    case "profile_member": return rowKey(item.kind, labelKey(item.profileName), item.deviceMac);
    case "blocked_device": return rowKey(item.kind, item.deviceMac);
    case "domain_entry": return rowKey(item.kind, labelKey(item.profileName), item.list, item.domain);
    case "history": return rowKey(item.kind, item.at);
  }
}

function overlaps(a: { protocol: Protocol; externalPort: string }, b: typeof a): boolean {
  if (a.protocol !== b.protocol && a.protocol !== "both" && b.protocol !== "both") return false;
  const first = portBounds(a.externalPort);
  const second = portBounds(b.externalPort);
  return first !== null && second !== null && first[0] <= second[1] && second[0] <= first[1];
}

const ipv4Number = (ip: string) => ip.split(".").reduce((total, part) => total * 256 + Number(part), 0);

function reservable(state: RecoveryState, ip: string, mac: string): boolean {
  const lan = state.routing.lan;
  if (!lan) return false;
  const [base, bits] = lan.subnet.split("/");
  if (!base || !isIPv4(base) || !bits || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) return false;
  const start = ipv4Number(base);
  const end = start + 2 ** (32 - Number(bits)) - 1;
  const address = ipv4Number(ip);
  if (address <= start || address >= end || ip === lan.gateway) return false;
  return !state.devices.some((device) => device.connected !== false && device.ipv4 === ip
    && normalMac(device.mac) !== mac && device.ssid !== "guest");
}

const refOnly = (item: RecoveryItem) => item.kind === "profile_member" || item.kind === "blocked_device" || item.kind === "history";
const matchesDevice = (state: RecoveryState, mac: string) => state.devices.filter((device) => normalMac(device.mac) === mac);
const exactPort = (left: string, right: string) => JSON.stringify(portBounds(left)) === JSON.stringify(portBounds(right));

function planRow(item: RecoveryItem, snapshot: RecoverySnapshot, state: RecoveryState): PlannedRow {
  const key = recoveryItemIdentity(item);
  const row = (status: RestoreRow["status"], reason?: string): PlannedRow => ({ key, item, status, reason: status === "present" ? undefined : reason });
  const addition = (operation: RecoveryOperation): PlannedRow => ({ ...row("add"), operation });
  const dependency = (kind: RecoveryKind, keyToFind: string): PlannedRow => {
    const candidate = snapshot.items.find((entry) => entry.kind === kind && recoveryItemIdentity(entry) === keyToFind);
    if (candidate && planRow(candidate, snapshot, state).status === "add") {
      return { ...row("add", "Select its prerequisite as well."), requires: [keyToFind] };
    }
    return row("missing_reference", kind === "reservation" ? "The destination has no reservation for this device." : "The destination has no matching profile.");
  };

  if (refOnly(item)) return row("reference_only", "This entry is kept for reference.");
  if (snapshot.items.filter((candidate) => recoveryItemIdentity(candidate) === key).length > 1) {
    return row("conflict", "The snapshot contains duplicate entries for this setting.");
  }

  switch (item.kind) {
    case "reservation": {
      if (snapshot.items.some((candidate) => candidate.kind === "reservation" && candidate !== item && candidate.ip === item.ip)) {
        return row("conflict", "The snapshot assigns this address to multiple reservations.");
      }
      const matching = state.routing.reservations.filter((reservation) => normalMac(reservation.mac) === item.deviceMac || reservation.ip === item.ip);
      if (matching.length) {
        const existing = matching[0]!;
        return row(matching.length === 1 && normalMac(existing.mac) === item.deviceMac && existing.ip === item.ip
          && existing.name.trim() === item.description ? "present" : "conflict", "A destination reservation already uses the device or address.");
      }
      if (state.capabilities.reservation !== "supported") break;
      const devices = matchesDevice(state, item.deviceMac);
      if (devices.length !== 1 || devices[0]?.ssid === "guest") {
        return row("missing_reference", "The device requires a unique match on the destination's main network.");
      }
      if (!reservable(state, item.ip, item.deviceMac)) return row("conflict", "The requested address is unavailable on the destination LAN.");
      return addition({ kind: item.kind, input: { mac: item.deviceMac, ip: item.ip, description: item.description } });
    }
    case "forward": {
      if (snapshot.items.some((candidate) => candidate.kind === "forward" && candidate !== item && overlaps(candidate, item))) {
        return row("conflict", "The snapshot contains overlapping port forwards.");
      }
      const mac = item.deviceMac;
      if (!mac) return row("missing_reference", "The snapshot could not associate this forward with a reservation.");
      const devices = matchesDevice(state, mac);
      const reservations = state.routing.reservations.filter((reservation) => normalMac(reservation.mac) === mac);
      const existing = state.routing.forwards.filter((forward) => overlaps(forward, item));
      const reservation = reservations[0];
      const uniqueAddress = reservation !== undefined
        && state.routing.reservations.filter((candidate) => candidate.ip === reservation.ip).length === 1;
      if (existing.length) {
        const forward = existing[0]!;
        return row(existing.length === 1 && uniqueAddress && reservations.length === 1 && forward.ip === reservation.ip
          && (forward.deviceId === null || (devices.length === 1 && forward.deviceId === devices[0]?.id))
          && forward.protocol === item.protocol && exactPort(forward.externalPort, item.externalPort)
          && exactPort(forward.internalPort, item.internalPort) && forward.enabled === item.enabled
          && forward.name.trim() === item.description ? "present" : "conflict", "A destination forward already uses these ports.");
      }
      if (state.capabilities.forward !== "supported") break;
      if (item.externalPort.includes("-") && state.capabilities.forwardRange !== "supported") {
        return row("unsupported", "Port range support has not been verified for the destination.");
      }
      if (devices.length !== 1 || devices[0]?.ssid === "guest") {
        return row("missing_reference", "The device requires a unique match on the destination's main network.");
      }
      if (!reservations.length) return dependency("reservation", rowKey("reservation", mac));
      if (reservations.length !== 1 || !uniqueAddress) return row("conflict", "The device's destination reservation is ambiguous.");
      return addition({ kind: item.kind, input: {
        ip: reservation.ip, externalPort: item.externalPort, internalPort: item.internalPort, protocol: item.protocol,
        description: item.description, enabled: item.enabled,
      } });
    }
    case "profile": {
      const existing = state.profiles.filter((profile) => labelKey(profile.name) === labelKey(item.name));
      if (existing.length) {
        return row(existing.length === 1 && existing[0]?.name.trim() === item.name ? "present" : "conflict", "A destination profile already uses this name.");
      }
      if (state.capabilities.profile !== "supported") break;
      return addition({ kind: item.kind, input: { name: item.name, deviceIds: [] } });
    }
    case "domain_entry": {
      const other = item.list === "allow" ? "block" : "allow";
      const profileName = labelKey(item.profileName);
      if (snapshot.items.some((candidate) => candidate.kind === "domain_entry" && labelKey(candidate.profileName) === profileName &&
        candidate.list === other && candidate.domain === item.domain)) {
        return row("conflict", "The snapshot places this domain on both lists.");
      }
      const profiles = state.profiles.filter((profile) => labelKey(profile.name) === profileName);
      if (profiles.length > 1) return row("conflict", "The destination profile name is ambiguous.");
      const profile = profiles[0];
      const policy = profile && state.domainPolicies?.get(profile.id);
      if (policy?.[other].includes(item.domain)) return row("conflict", "The domain is already on the opposite list.");
      if (policy?.[item.list].includes(item.domain)) return row("present");
      if (state.capabilities.domain_entry !== "supported") break;
      if (!profile) return dependency("profile", rowKey("profile", profileName));
      if (!policy) return row("unsupported", "The destination domain list could not be read.");
      return addition({ kind: item.kind, profileId: profile.id, list: item.list, domain: item.domain });
    }
    case "schedule": {
      const profiles = state.profiles.filter((profile) => labelKey(profile.name) === labelKey(item.profileName));
      if (profiles.length > 1) return row("conflict", "The destination profile name is ambiguous.");
      const profile = profiles[0];
      const matching = profile?.schedules.filter((schedule) => labelKey(schedule.name) === labelKey(item.name)) ?? [];
      if (matching.length) {
        const existing = matching[0]!;
        const sameDays = new Set(existing.days).size === item.days.length && item.days.every((day) => existing.days.includes(day));
        return row(matching.length === 1 && existing.name.trim() === item.name && sameDays
          && existing.start === item.start && existing.end === item.end && existing.enabled === item.enabled
          ? "present" : "conflict", "A destination schedule already uses this name.");
      }
      if (state.capabilities.schedule !== "supported") break;
      if (!profile) return dependency("profile", rowKey("profile", labelKey(item.profileName)));
      return addition({
        kind: item.kind, profileId: profile.id,
        input: { name: item.name, days: item.days, start: item.start, end: item.end, enabled: item.enabled },
      });
    }
  }
  return row("unsupported", "Write support has not been verified for the destination.");
}

function plan(snapshot: RecoverySnapshot, state: RecoveryState): PlannedRow[] {
  const counts = new Map<string, number>();
  return snapshot.items.map((item) => {
    const row = planRow(item, snapshot, state);
    const occurrence = counts.get(row.key) ?? 0;
    counts.set(row.key, occurrence + 1);
    return occurrence ? { ...row, key: `${row.key}#${occurrence + 1}` } : row;
  });
}

function sameDestination(item: RecoveryItem, operation: RecoveryOperation, state: RecoveryState): boolean {
  if (item.kind === "forward" && operation.kind === "forward") {
    return state.routing.reservations.some((reservation) =>
      normalMac(reservation.mac) === item.deviceMac && reservation.ip === operation.input.ip);
  }
  if ((item.kind === "schedule" && operation.kind === "schedule") ||
      (item.kind === "domain_entry" && operation.kind === "domain_entry")) {
    return state.profiles.some((profile) => profile.id === operation.profileId && labelKey(profile.name) === labelKey(item.profileName));
  }
  return true;
}

const token = (state: RecoveryState, rows: PlannedRow[]) =>
  createHash("sha256").update(JSON.stringify([state.target, rows])).digest("hex");

export async function previewRestore(input: unknown, adapter: RecoveryAdapter): Promise<RestorePreview> {
  const snapshot = recoverySnapshotSchema.parse(input);
  const state = await adapter.read();
  const rows = plan(snapshot, state);
  return {
    target: state.target,
    previewToken: token(state, rows),
    rows: rows.map(({ operation: _operation, ...row }) => row),
  };
}

export async function applyRestore(
  input: unknown,
  rawSelection: z.input<typeof restoreApplyInputSchema>,
  adapter: RecoveryAdapter,
): Promise<RestoreResult> {
  const selection = restoreApplyInputSchema.parse(rawSelection);
  if (!selection.confirm) throw new CommandError("needs_confirm", "Confirm the selected restore before applying it.");
  const snapshot = recoverySnapshotSchema.parse(input);
  const initial = await adapter.read();
  if (inProgress.has(initial.target)) throw new CommandError("bad_params", "A restore is already running for this destination.");
  inProgress.add(initial.target);
  try {
    const planned = plan(snapshot, initial);
    if (selection.previewToken !== token(initial, planned)) {
      throw new CommandError("bad_params", "The restore preview has changed. Preview the destination again.");
    }
    const selected = new Set(selection.selected);
    const known = new Set(planned.map((row) => row.key));
    if (selected.size !== selection.selected.length || selection.selected.some((key) => !known.has(key))) {
      throw new CommandError("bad_params", "Choose distinct rows from the current restore preview.");
    }
    // Dependent additions are processed after their selected prerequisites.
    const chosen = planned.filter((row) => selected.has(row.key))
      .sort((a, b) => Number(Boolean(a.requires)) - Number(Boolean(b.requires)));
    const outcomes = new Map<string, RestoreResult["rows"][number]>();
    const afterPrerequisite = new Map<string, RecoveryOperation>();
    let interrupted = false;
    for (const row of chosen) {
      const record = (status: RestoreResult["rows"][number]["status"], reason?: string) =>
        outcomes.set(row.key, { key: row.key, status, reason });

      if (row.status === "present") {
        record("already_present");
        continue;
      }
      if (row.status !== "add") {
        record("skipped", row.reason);
        continue;
      }
      if (interrupted) {
        record("pending", "Preview again after checking the interrupted write.");
        continue;
      }
      if (row.requires?.some((key) => outcomes.get(key)?.status !== "applied")) {
        record("skipped", "The selected prerequisite was not applied and verified.");
        continue;
      }

      let fresh: RecoveryState;
      try {
        fresh = await adapter.read();
      } catch {
        record("pending", "The destination could not be read before writing. Preview again.");
        interrupted = true;
        continue;
      }
      if (fresh.target !== initial.target) {
        record("pending", "The destination changed during the restore. Preview again.");
        interrupted = true;
        continue;
      }
      const current = planRow(row.item, snapshot, fresh);
      if (current.status === "present") {
        record("already_present");
        continue;
      }
      const expected = row.operation ?? afterPrerequisite.get(row.key);
      if (current.status !== "add" || !current.operation || !expected
        || JSON.stringify(expected) !== JSON.stringify(current.operation)) {
        record("skipped", current.reason ?? "The destination changed after the preview. Preview again.");
        continue;
      }

      // Reconcile even when the adapter throws. A dropped response may follow a successful add.
      try {
        await adapter.add(current.operation);
      } catch {
        // The freshly read state is the only confirmation.
      }
      try {
        const readBack = await adapter.read();
        if (readBack.target === initial.target && planRow(row.item, snapshot, readBack).status === "present"
          && sameDestination(row.item, current.operation, readBack)) {
          record("applied");
          for (const dependent of chosen.filter((candidate) => candidate.requires?.includes(row.key))) {
            const plannedDependent = planRow(dependent.item, snapshot, readBack);
            if (plannedDependent.status === "add" && plannedDependent.operation) {
              afterPrerequisite.set(dependent.key, plannedDependent.operation);
            }
          }
          continue;
        }
      } catch {
        // The write may have applied. Stop until a new preview can establish the current state.
      }
      record("unverified", "The write could not be verified. Preview again before retrying.");
      interrupted = true;
    }
    return { target: initial.target, rows: selection.selected.map((key) => outcomes.get(key)!) };
  } finally {
    inProgress.delete(initial.target);
  }
}

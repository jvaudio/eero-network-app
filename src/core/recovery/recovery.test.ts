import { describe, expect, it } from "vitest";
import {
  applyRestore, exportSnapshot, previewRestore, recoverySnapshotSchema,
  type RecoveryAdapter, type RecoveryItem, type RecoveryOperation, type RecoverySnapshot, type RecoveryState,
} from "./index";

const mac = "02:00:00:00:00:01";
const otherMac = "02:00:00:00:00:02";
const ip = "192.168.4.20";
const reservation = { kind: "reservation", deviceMac: mac, ip, description: "Recorder" } as const;
const forward = {
  kind: "forward", deviceMac: mac, protocol: "tcp", externalPort: "8080", internalPort: "80", description: "Web", enabled: true,
} as const;
const profile = { kind: "profile", name: "Family" } as const;
const schedule: RecoveryItem = {
  kind: "schedule", profileName: profile.name, name: "Bedtime", days: ["MON", "TUE"], start: "22:00", end: "06:00", enabled: true,
};
const snapshot = (...items: RecoveryItem[]): RecoverySnapshot => ({ version: 1, items });

function fixture() {
  const state: RecoveryState = {
    target: "fake:network-a",
    capabilities: { reservation: "supported", forward: "supported", profile: "supported", schedule: "supported" },
    devices: [{ id: "device-1", mac, ipv4: ip, ssid: "main", connected: true }, { id: "device-2", mac: otherMac, ipv4: null, ssid: "main" }],
    profiles: [],
    routing: {
      reservations: [], forwards: [],
      lan: {
        subnet: "192.168.4.0/24", gateway: "192.168.4.1", size: 256,
        pool: { start: "192.168.4.100", end: "192.168.4.200", leased: 0, size: 101 },
        staticRange: { start: "192.168.4.2", end: "192.168.4.99" },
      },
    },
  };
  const writes: RecoveryOperation[] = [];
  let reads = 0;

  const adapter: RecoveryAdapter = {
    async read() {
      reads++;
      return structuredClone(state);
    },
    async add(op) {
      writes.push(op);
      const id = `new-${writes.length}`;
      switch (op.kind) {
        case "reservation":
          state.routing.reservations.push({ id, deviceId: "device-1", name: op.input.description, mac: op.input.mac, ip: op.input.ip, forwards: 0 });
          break;
        case "forward":
          state.routing.forwards.push({
            id, deviceId: "device-1", name: op.input.description, ip: op.input.ip, externalPort: op.input.externalPort,
            internalPort: op.input.internalPort, enabled: op.input.enabled, protocol: op.input.protocol,
          });
          break;
        case "profile":
          state.profiles.push({ id, name: op.input.name, state: "active", paused: false, deviceIds: op.input.deviceIds, devicesOnline: 0, schedules: [], nextChange: null });
          break;
        case "schedule":
          state.profiles.find((p) => p.id === op.profileId)?.schedules.push({ id, ...op.input });
          break;
      }
    },
  };
  return { adapter, state, writes, readCount: () => reads };
}

async function applyAll(adapter: RecoveryAdapter, source: RecoverySnapshot) {
  const preview = await previewRestore(source, adapter);
  return applyRestore(source, { confirm: true, previewToken: preview.previewToken, selected: preview.rows.map((row) => row.key) }, adapter);
}

describe("recovery snapshot v1", () => {
  it("exports only supported fields and optional reference data", async () => {
    const { adapter, state } = fixture();
    await applyAll(adapter, snapshot(reservation, forward, profile, schedule));
    state.profiles[0]!.deviceIds.push("device-1");
    state.profiles[0]!.paused = true;
    state.devices[1]!.blocked = true;
    Object.assign(state, { history: [{ at: "2026-01-02T10:00:00Z", message: "secret activity" }], password: "secret Wi-Fi" });
    Object.assign(state.routing.forwards[0]!, { providerToken: "secret credential" });
    expect(exportSnapshot(state)).toEqual(snapshot(reservation, forward, profile,
      { kind: "profile_member", profileName: "Family", deviceMac: mac }, schedule,
      { kind: "blocked_device", deviceMac: otherMac }, { kind: "history", at: "2026-01-02T10:00:00Z" },
    ));
  });

  it("rejects unknown versions, raw credentials, unsupported kinds and invalid ranges", () => {
    for (const value of [
      { version: 2, items: [] },
      { version: 1, password: "secret", items: [] },
      { version: 1, items: [{ ...reservation, accessToken: "secret" }] },
      { version: 1, items: [{ kind: "domain_list", domains: ["example.invalid"] }] },
      { version: 1, items: [{ ...forward, externalPort: "10000-10001", internalPort: "1" }] },
      { version: 1, items: [{ ...schedule, end: schedule.start }] },
    ]) {
      expect(recoverySnapshotSchema.safeParse(value).success).toBe(false);
    }
  });

  it("normalizes address, port and weekday spellings deterministically", () => {
    expect(recoverySnapshotSchema.parse(snapshot(
      { ...forward, deviceMac: "02-00-00-00-00-01", externalPort: " 08080-8080 " },
      { ...schedule, days: ["TUE", "MON", "MON"] },
    ))).toEqual(snapshot(forward, schedule));
  });
});

describe("selective restore", () => {
  it("applies only selected rows, resolves selected prerequisites and reads back each write", async () => {
    const { adapter, writes, readCount } = fixture();
    const source = snapshot(forward, profile, reservation, schedule);
    const preview = await previewRestore(source, adapter);
    const [forwardRow, , reservationRow, scheduleRow] = preview.rows;
    expect(forwardRow!.requires).toEqual([reservationRow!.key]);
    const result = await applyRestore(source, {
      confirm: true, previewToken: preview.previewToken, selected: [forwardRow!.key, reservationRow!.key, scheduleRow!.key],
    }, adapter);
    expect(writes.map((op) => op.kind)).toEqual(["reservation", "forward"]);
    expect(readCount()).toBe(6);
    expect(result.rows.map((row) => row.status)).toEqual(["applied", "applied", "skipped"]);
  });

  it("skips missing or reference-only items even when selected", async () => {
    const { adapter, writes } = fixture();
    const source = snapshot(forward, schedule, { ...reservation, deviceMac: "02:11:22:33:44:55" }, {
      kind: "profile_member", profileName: profile.name, deviceMac: mac,
    }, { kind: "blocked_device", deviceMac: otherMac }, { kind: "history", at: "2026-01-02T10:00:00Z" });
    const preview = await previewRestore(source, adapter);
    expect(preview.rows.map((row) => row.status)).toEqual([
      "missing_reference", "missing_reference", "missing_reference", "reference_only", "reference_only", "reference_only",
    ]);
    expect((await applyAll(adapter, source)).rows.every((row) => row.status === "skipped")).toBe(true);
    expect(writes).toEqual([]);
  });

  it("denies unknown or unsupported capability decisions, including port ranges", async () => {
    const { adapter, state, writes } = fixture();
    await applyAll(adapter, snapshot(reservation));
    const candidate = { ...forward, externalPort: "9000-9001", internalPort: "100-101" };
    state.capabilities = { profile: "unsupported", forward: "supported", forwardRange: "unknown" };
    const source = snapshot(candidate, profile, { ...reservation, deviceMac: otherMac, ip: "192.168.4.30" });
    const preview = await previewRestore(source, adapter);
    expect(preview.rows.map((row) => row.status)).toEqual(["unsupported", "unsupported", "unsupported"]);
    await applyAll(adapter, source);
    expect(writes.map((row) => row.kind)).toEqual(["reservation"]);
  });

  it("detects same-protocol port overlaps and duplicate or conflicting reservation identities", async () => {
    const { adapter, state, writes } = fixture();
    state.routing.reservations.push({ id: "existing", mac: otherMac, ip, name: "Other", deviceId: "device-2", forwards: 0 });
    const source = snapshot(reservation, { ...reservation, ip: "192.168.4.30" }, forward, { ...forward, protocol: "both" });
    const preview = await previewRestore(source, adapter);
    expect(preview.rows.map((row) => row.status)).toEqual(["conflict", "conflict", "conflict", "conflict"]);
    expect(new Set(preview.rows.map((row) => row.key)).size).toBe(4);
    expect((await previewRestore(snapshot(reservation), adapter)).rows[0]?.status).toBe("conflict");
    await applyAll(adapter, source);
    expect(writes).toEqual([]);
  });

  it("requires confirmation, distinct selected rows and a current target-bound preview", async () => {
    const { adapter, state, writes } = fixture();
    const source = snapshot(reservation);
    const preview = await previewRestore(source, adapter);
    const key = preview.rows[0]!.key;
    const chosen = { confirm: true, previewToken: preview.previewToken, selected: [key] };
    await expect(applyRestore(source, { ...chosen, confirm: false }, adapter)).rejects.toMatchObject({ code: "needs_confirm" });
    await expect(applyRestore(source, { ...chosen, selected: [key, key] }, adapter)).rejects.toMatchObject({ code: "bad_params" });
    state.target = "fake:network-b";
    await expect(applyRestore(source, chosen, adapter)).rejects.toMatchObject({ code: "bad_params" });
    state.target = "fake:network-a";
    state.devices[0]!.ssid = "guest";
    await expect(applyRestore(source, chosen, adapter)).rejects.toMatchObject({ code: "bad_params" });
    expect(writes).toEqual([]);
  });

  it("preserves verified writes on an interrupted run and reconciles an uncertain write before retry", async () => {
    const { adapter, writes } = fixture();
    const source = snapshot(reservation, profile, schedule, forward);
    const baseRead = adapter.read;
    const baseAdd = adapter.add;
    let failNextRead = false;
    adapter.read = async () => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error("synthetic connection lost");
      }
      return baseRead();
    };
    adapter.add = async (op) => {
      await baseAdd(op);
      if (op.kind === "profile") failNextRead = true;
    };

    const first = await applyAll(adapter, source);
    expect(first.rows.map((row) => row.status)).toEqual(["applied", "unverified", "pending", "pending"]);
    expect(writes.map((op) => op.kind)).toEqual(["reservation", "profile"]);
    const retry = await applyAll(adapter, source);
    expect(retry.rows.map((row) => row.status)).toEqual(["already_present", "already_present", "applied", "applied"]);
    expect(writes.map((op) => op.kind)).toEqual(["reservation", "profile", "schedule", "forward"]);
  });

  it("reconciles a thrown write when read-back confirms it and stops when a success response has no matching state", async () => {
    const { adapter, writes } = fixture();
    const baseAdd = adapter.add;
    adapter.add = async (op) => {
      if (op.kind !== "reservation") return { success: true };
      await baseAdd(op);
      throw new Error("synthetic lost response");
    };
    const result = await applyAll(adapter, snapshot(reservation, profile, forward));
    expect(result.rows.map((row) => row.status)).toEqual(["applied", "unverified", "pending"]);
    expect(writes.map((op) => op.kind)).toEqual(["reservation"]);
  });

  it("checks again immediately ahead of each write when an earlier step succeeded", async () => {
    const { adapter, state, writes } = fixture();
    const baseRead = adapter.read;
    adapter.read = async () => {
      const observed = await baseRead();
      if (writes.length === 1 && observed.capabilities.forward === "supported") state.capabilities.forward = "unknown";
      return observed;
    };
    const result = await applyAll(adapter, snapshot(reservation, forward));
    expect(result.rows.map((row) => row.status)).toEqual(["applied", "skipped"]);
    expect(writes.map((op) => op.kind)).toEqual(["reservation"]);
  });

  it("does not move a dependent forward when the newly created reservation changes before the next write", async () => {
    const { adapter, state, writes } = fixture();
    const baseRead = adapter.read;
    adapter.read = async () => {
      const observed = await baseRead();
      if (writes.length === 1) state.routing.reservations[0]!.ip = "192.168.4.30";
      return observed;
    };
    const result = await applyAll(adapter, snapshot(reservation, forward));
    expect(result.rows.map((row) => row.status)).toEqual(["applied", "skipped"]);
    expect(writes.map((op) => op.kind)).toEqual(["reservation"]);
  });
});

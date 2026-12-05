import { describe, expect, it } from "vitest";
import { compareConfigSnapshots, type ConfigDriftSnapshot } from "./drift";

function snapshot(observedAt: number, settings: ConfigDriftSnapshot["settings"]): ConfigDriftSnapshot {
  return { networkId: "fictional-site", observedAt, source: "synthetic", settings };
}

const previous = snapshot(1_000, {
  "profile:office": { fingerprint: "aaa" },
  "port:service": { fingerprint: "bbb" },
  "reservation:printer": { fingerprint: null },
  "profile:lab": { fingerprint: "ccc" },
});

const current = snapshot(2_000, {
  "profile:office": { fingerprint: "ddd", reportedChange: { at: 1_500, actor: "Fixture operator" } },
  "port:service": { fingerprint: null, reportedChange: { at: 999, actor: "Earlier fixture operator" } },
  "reservation:printer": { fingerprint: "eee" },
});

describe("config drift", () => {
  it("shows reported changes and observation windows, and preserves unavailable reads", () => {
    expect(compareConfigSnapshots(previous, current)).toEqual({
      status: "compared",
      changes: [
        { settingId: "port:service", kind: "removed", lastObservedBefore: 1_000, firstObservedAfter: 2_000, reportedAt: null, actor: null, source: "synthetic" },
        { settingId: "profile:office", kind: "changed", lastObservedBefore: 1_000, firstObservedAfter: 2_000, reportedAt: 1_500, actor: "Fixture operator", source: "synthetic" },
        { settingId: "reservation:printer", kind: "added", lastObservedBefore: 1_000, firstObservedAfter: 2_000, reportedAt: null, actor: null, source: "synthetic" },
      ],
      unavailableSettingIds: ["profile:lab"],
    });
  });

  it("requires chronological snapshots with matching site and collection source", () => {
    expect(compareConfigSnapshots(current, current)).toEqual({ status: "incomparable", reason: "invalid-times" });
    expect(compareConfigSnapshots(previous, { ...current, networkId: "other-site" })).toEqual({ status: "incomparable", reason: "different-network" });
    expect(compareConfigSnapshots(previous, { ...current, source: "provider" })).toEqual({ status: "incomparable", reason: "different-source" });
  });

  it("shows a later observed return to the original value without guessing who changed it", () => {
    const later = snapshot(3_000, previous.settings);
    const existing = compareConfigSnapshots(current, later);
    expect(existing.status).toBe("compared");
    if (existing.status !== "compared") return;
    expect(existing.changes.find((change) => change.settingId === "profile:office")).toMatchObject({
      kind: "changed", actor: null, lastObservedBefore: 2_000, firstObservedAfter: 3_000,
    });
    expect(compareConfigSnapshots(previous, later)).toEqual({ status: "compared", changes: [], unavailableSettingIds: [] });
  });
});

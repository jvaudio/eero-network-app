/** Metadata projected by the authorized snapshot reader. Fingerprints cover password-free settings. */
export type ConfigDriftSnapshot = {
  networkId: string;
  observedAt: number;
  source: "provider" | "synthetic";
  settings: Readonly<Record<string, ConfigSettingObservation>>;
};

export type ConfigSettingObservation = {
  /** Null denotes confirmed absence. Omit the setting from a snapshot when its state is unavailable. */
  fingerprint: string | null;
  /** A change record that the source tied to this setting and value. */
  reportedChange?: { at: number; actor: string | null };
};

export type ConfigDrift = {
  settingId: string;
  kind: "added" | "removed" | "changed";
  lastObservedBefore: number;
  firstObservedAfter: number;
  reportedAt: number | null;
  actor: string | null;
  source: ConfigDriftSnapshot["source"];
};

export type ConfigComparison =
  | { status: "incomparable"; reason: "different-network" | "different-source" | "invalid-times" }
  | { status: "compared"; changes: ConfigDrift[]; unavailableSettingIds: string[] };

/** Compare two reads. The comparison estimates a change window and cannot confirm a restore. */
export function compareConfigSnapshots(before: ConfigDriftSnapshot, after: ConfigDriftSnapshot): ConfigComparison {
  if (before.networkId !== after.networkId) return { status: "incomparable", reason: "different-network" };
  if (before.source !== after.source) return { status: "incomparable", reason: "different-source" };
  if (!Number.isSafeInteger(before.observedAt) || !Number.isSafeInteger(after.observedAt) || before.observedAt >= after.observedAt) {
    return { status: "incomparable", reason: "invalid-times" };
  }

  const changes: ConfigDrift[] = [];
  const unavailableSettingIds: string[] = [];
  const settings = new Set([...Object.keys(before.settings), ...Object.keys(after.settings)]);
  for (const settingId of [...settings].sort()) {
    if (!Object.hasOwn(before.settings, settingId) || !Object.hasOwn(after.settings, settingId)) {
      unavailableSettingIds.push(settingId);
      continue;
    }
    const previous = before.settings[settingId];
    const current = after.settings[settingId];
    if (!previous || !current) {
      unavailableSettingIds.push(settingId);
      continue;
    }
    if (previous.fingerprint === current.fingerprint) continue;
    const reported = current.reportedChange;
    const attribution = reported && Number.isSafeInteger(reported.at) && reported.at > before.observedAt && reported.at <= after.observedAt
      ? reported : undefined;
    changes.push({
      settingId,
      kind: previous.fingerprint === null ? "added" : current.fingerprint === null ? "removed" : "changed",
      lastObservedBefore: before.observedAt,
      firstObservedAfter: after.observedAt,
      reportedAt: attribution?.at ?? null,
      actor: attribution?.actor ?? null,
      source: after.source,
    });
  }
  return { status: "compared", changes, unavailableSettingIds };
}

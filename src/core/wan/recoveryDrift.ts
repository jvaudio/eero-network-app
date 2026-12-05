import { createHash } from "node:crypto";
import {
  recoveryItemIdentity,
  recoveryObservationSchema,
  type RecoveryItem,
  type RecoveryKind,
  type RecoveryObservation,
} from "../recovery";
import { compareConfigSnapshots, type ConfigComparison, type ConfigDriftSnapshot } from "./drift";

export type TimedRecoveryObservation = RecoveryObservation & Pick<ConfigDriftSnapshot, "networkId" | "observedAt" | "source">;

type ComparableItem = Extract<RecoveryItem, { kind: RecoveryKind }>;
type ObservedItem = { kind: RecoveryKind; fingerprints: (string | undefined)[] };

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function indexObservation(input: RecoveryObservation) {
  const { snapshot, coveredKinds } = recoveryObservationSchema.parse(input);
  const covered = new Set(coveredKinds);
  const profiles = new Set<string>();
  const ambiguousProfiles = new Set<string>();
  for (const item of snapshot.items) {
    if (item.kind !== "profile") continue;
    const identity = recoveryItemIdentity(item);
    if (profiles.has(identity)) ambiguousProfiles.add(identity);
    profiles.add(identity);
  }
  if (ambiguousProfiles.size) {
    covered.delete("schedule");
    covered.delete("domain_entry");
  }

  const items = new Map<string, ObservedItem>();
  for (const item of snapshot.items) {
    if (item.kind === "profile_member" || item.kind === "blocked_device" || item.kind === "history") continue;
    const identity = recoveryItemIdentity(item);
    const observed = items.get(identity) ?? { kind: item.kind, fingerprints: [] };
    const parentIsAmbiguous = "profileName" in item
      && ambiguousProfiles.has(recoveryItemIdentity({ kind: "profile", name: item.profileName }));
    observed.fingerprints.push(parentIsAmbiguous ? undefined : fingerprint(item));
    items.set(identity, observed);
  }
  return { items, covered };
}

function fingerprint(item: ComparableItem): string | undefined {
  // A forward with an unresolved destination cannot attest to its own value.
  if (item.kind === "forward" && item.deviceMac === null) return undefined;
  return hash(JSON.stringify(item));
}

export function compareRecoveryObservations(before: TimedRecoveryObservation, after: TimedRecoveryObservation): ConfigComparison {
  const previous = indexObservation({ snapshot: before.snapshot, coveredKinds: before.coveredKinds });
  const current = indexObservation({ snapshot: after.snapshot, coveredKinds: after.coveredKinds });
  const left: Record<string, { fingerprint: string | null }> = {};
  const right: typeof left = {};

  for (const [identity, { kind }] of new Map([...previous.items, ...current.items])) {
    const earlier = previous.items.get(identity);
    const later = current.items.get(identity);
    const settingId = `${kind}:${hash(JSON.stringify([before.networkId, identity]))}`;
    if ((earlier?.fingerprints.length ?? 0) > 1 || (later?.fingerprints.length ?? 0) > 1) {
      // Use a single placeholder to make the comparison report this identity as unavailable.
      left[settingId] = { fingerprint: null };
      continue;
    }
    const earlierFingerprint = earlier ? earlier.fingerprints[0] : previous.covered.has(kind) ? null : undefined;
    const laterFingerprint = later ? later.fingerprints[0] : current.covered.has(kind) ? null : undefined;
    if (earlierFingerprint !== undefined) left[settingId] = { fingerprint: earlierFingerprint };
    if (laterFingerprint !== undefined) right[settingId] = { fingerprint: laterFingerprint };
    if (earlierFingerprint === undefined && laterFingerprint === undefined) left[settingId] = { fingerprint: null };
  }

  return compareConfigSnapshots({ ...before, settings: left }, { ...after, settings: right });
}

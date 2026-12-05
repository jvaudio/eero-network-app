import { describe, expect, it } from "vitest";
import {
  resolveNetworkCapabilities,
  type CapabilityFeature,
  type CapabilityReason,
  type FeatureObservation,
  type NetworkCapabilities,
  type NetworkCapabilityObservation,
} from "./capabilities";

const verified: FeatureObservation = {
  support: "supported",
  entitlement: "allowed",
  readAccess: "allowed",
  writeAccess: "allowed",
  readOperation: "verified",
  writeOperation: "verified",
};

const syntheticOwner: NetworkCapabilityObservation = {
  networkId: "test-network",
  plan: "plus",
  role: "owner",
  mode: "nat",
  gatewayModel: "Fixture router",
  gatewayFirmware: "fixture-firmware",
  evidenceSource: "provider",
  freshness: "fresh",
  features: {
    usage: { ...verified, writeOperation: "unverified" },
    historicalUsage: verified,
    contentFilters: verified,
    domainLists: verified,
    advancedSecurity: verified,
    adBlocking: verified,
    backupInternet: verified,
    ddns: verified,
    radioAnalytics: { ...verified, modelApplicability: "supported" },
  },
};

type Fixture = {
  label: string;
  context?: Partial<NetworkCapabilityObservation>;
  feature?: CapabilityFeature;
  facts?: FeatureObservation;
  operation?: "read" | "write";
  state: NetworkCapabilities["features"][CapabilityFeature]["read"]["state"];
  reason: CapabilityReason;
};

describe("resolveNetworkCapabilities", () => {
  it.each<Fixture>([
    { label: "free usage", context: { plan: "free" }, feature: "usage", operation: "read", state: "available", reason: "eligible" },
    { label: "free paid feature", context: { plan: "free" }, state: "unavailable", reason: "plus_required" },
    { label: "Plus trial normalized to plus", state: "available", reason: "eligible" },
    { label: "retail or provider backup entitlement", context: { plan: "free" }, feature: "backupInternet", state: "available", reason: "eligible" },
    { label: "unconfirmed backup eligibility", context: { plan: "free" }, feature: "backupInternet", facts: { ...verified, entitlement: undefined }, state: "unknown", reason: "entitlement_unknown" },
    { label: "unknown plan", context: { plan: "unknown" }, state: "unknown", reason: "plan_unknown" },
    { label: "unknown mode", context: { mode: null }, state: "unknown", reason: "mode_unknown" },
    { label: "unknown role", context: { role: "unknown" }, state: "unknown", reason: "role_unknown" },
    { label: "restricted role", context: { role: "restricted" }, state: "unavailable", reason: "access_denied" },
    { label: "admin with feature permission", context: { role: "admin" }, state: "available", reason: "eligible" },
    { label: "missing write permission", facts: { ...verified, writeAccess: undefined }, state: "unknown", reason: "access_unknown" },
    { label: "explicit denial", facts: { ...verified, writeAccess: "denied" }, state: "unavailable", reason: "access_denied" },
    { label: "unknown provider write", facts: { ...verified, writeOperation: "unverified" }, state: "unknown", reason: "operation_unverified" },
    { label: "independently verified read", facts: { ...verified, writeOperation: "unverified" }, operation: "read", state: "available", reason: "eligible" },
    { label: "unknown entitlement on Plus", facts: { ...verified, entitlement: undefined }, state: "unknown", reason: "entitlement_unknown" },
    { label: "denied entitlement on Plus", facts: { ...verified, entitlement: "denied" }, state: "unavailable", reason: "entitlement_denied" },
    { label: "unsupported feature", facts: { ...verified, support: "unsupported" }, state: "unavailable", reason: "unsupported" },
    { label: "unknown feature support", facts: { ...verified, support: undefined }, state: "unknown", reason: "support_unknown" },
    { label: "stale cloud evidence", context: { freshness: "stale" }, state: "stale", reason: "evidence_stale" },
    { label: "cloud unavailable", context: { freshness: "unavailable" }, state: "unavailable", reason: "cloud_unavailable" },
    { label: "no freshness evidence", context: { freshness: "unknown" }, state: "unknown", reason: "evidence_missing" },
    { label: "eligible DDNS in bridge", context: { mode: "bridged" }, feature: "ddns", state: "available", reason: "eligible" },
    { label: "eligible radio in bridge", context: { mode: "bridged" }, feature: "radioAnalytics", operation: "read", state: "available", reason: "eligible" },
    { label: "radio on Gen 1", feature: "radioAnalytics", facts: { ...verified, modelApplicability: "unsupported" }, operation: "read", state: "unavailable", reason: "model_unsupported" },
    { label: "uncertain radio hardware", feature: "radioAnalytics", facts: verified, operation: "read", state: "unknown", reason: "model_unknown" },
    { label: "uncertain firmware requirement", facts: { ...verified, firmwareApplicability: "unknown" }, state: "unknown", reason: "firmware_unknown" },
    { label: "unsupported firmware", facts: { ...verified, firmwareApplicability: "unsupported" }, state: "unavailable", reason: "firmware_unsupported" },
    { label: "demo evidence in demo", context: { evidenceSource: "demo" }, facts: { ...verified, writeOperation: "demo" }, state: "available", reason: "eligible" },
    { label: "demo evidence sent to provider", facts: { ...verified, writeOperation: "demo" }, state: "unknown", reason: "operation_unverified" },
    { label: "provider evidence sent to demo", context: { evidenceSource: "demo" }, state: "unknown", reason: "operation_unverified" },
  ])("$label", ({ context, feature = "domainLists", facts, operation = "write", state, reason }) => {
    const features = { ...syntheticOwner.features, ...context?.features };
    if (facts) features[feature] = facts;
    const result = resolveNetworkCapabilities({ ...syntheticOwner, ...context, features });
    expect(result.features[feature][operation]).toEqual({ state, reason });
  });

  it("denies each bridge-incompatible feature independently", () => {
    const { features } = resolveNetworkCapabilities({ ...syntheticOwner, mode: "bridged" });
    const blocked: CapabilityFeature[] = [
      "usage", "historicalUsage", "contentFilters", "domainLists", "advancedSecurity", "adBlocking", "backupInternet",
    ];
    for (const feature of blocked) {
      expect(features[feature].read).toEqual({ state: "unavailable", reason: "bridge_mode" });
      expect(features[feature].write).toEqual({ state: "unavailable", reason: "bridge_mode" });
    }
  });

  it("keeps the result scoped to the originating network and evidence", () => {
    const result = resolveNetworkCapabilities({
      ...syntheticOwner,
      networkId: "another-test-network",
      evidenceSource: "demo",
      features: {},
    });
    expect(result.networkId).toBe("another-test-network");
    expect(result.evidenceSource).toBe("demo");
    expect(result.features.domainLists.write).toEqual({ state: "unknown", reason: "support_unknown" });
  });
});

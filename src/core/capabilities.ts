import type { ConnectionMode } from "./model";

export type CapabilityRole = "owner" | "admin" | "restricted" | "unknown";
export type CapabilityPlan = "free" | "plus" | "unknown";
export type CapabilityEvidenceSource = "provider" | "demo";

const featurePolicies = {
  usage: { plus: false, bridge: false, modelEvidence: false },
  historicalUsage: { plus: true, bridge: false, modelEvidence: false },
  contentFilters: { plus: true, bridge: false, modelEvidence: false },
  domainLists: { plus: true, bridge: false, modelEvidence: false },
  advancedSecurity: { plus: true, bridge: false, modelEvidence: false },
  adBlocking: { plus: true, bridge: false, modelEvidence: false },
  ddns: { plus: true, bridge: true, modelEvidence: false },
  radioAnalytics: { plus: true, bridge: true, modelEvidence: true },
  backupInternet: { plus: true, bridge: false, modelEvidence: false },
} as const;

export type CapabilityFeature = keyof typeof featurePolicies;

type Support = "supported" | "unsupported" | "unknown";
type Access = "allowed" | "denied" | "unknown";
type OperationEvidence = "verified" | "demo" | "unverified";

export type FeatureObservation = {
  support?: Support;
  /** Feature-specific entitlement, independent of the account's plan label. */
  entitlement?: Access;
  readAccess?: Access;
  writeAccess?: Access;
  readOperation?: OperationEvidence;
  writeOperation?: OperationEvidence;
  // Supply applicability for the actual target, especially for per-node features.
  modelApplicability?: Support;
  firmwareApplicability?: Support;
};

type NetworkCapabilityContext = {
  networkId: string;
  role: CapabilityRole;
  plan: CapabilityPlan;
  mode: ConnectionMode | null;
  gatewayModel: string | null;
  gatewayFirmware: string | null;
  evidenceSource: CapabilityEvidenceSource;
};

export type NetworkCapabilityObservation = NetworkCapabilityContext & {
  // Adapters must use the weakest freshness of the evidence supplied here.
  freshness: "fresh" | "stale" | "unavailable" | "unknown";
  features: Partial<Record<CapabilityFeature, FeatureObservation>>;
};

export type CapabilityDecision =
  | { state: "available"; reason: "eligible" }
  | {
      state: "unavailable";
      reason: "bridge_mode" | "plus_required" | "access_denied" | "unsupported" |
        "model_unsupported" | "firmware_unsupported" | "cloud_unavailable" | "entitlement_denied";
    }
  | {
      state: "unknown";
      reason: "evidence_missing" | "mode_unknown" | "plan_unknown" | "role_unknown" |
        "access_unknown" | "support_unknown" | "model_unknown" | "firmware_unknown" |
        "operation_unverified" | "entitlement_unknown";
    }
  | { state: "stale"; reason: "evidence_stale" };

export type CapabilityReason = CapabilityDecision["reason"];

export type NetworkCapabilities = NetworkCapabilityContext & {
  features: Record<CapabilityFeature, { read: CapabilityDecision; write: CapabilityDecision }>;
};

function eligibility(
  context: NetworkCapabilityContext,
  freshness: NetworkCapabilityObservation["freshness"],
  feature: CapabilityFeature,
  facts: FeatureObservation,
): CapabilityDecision {
  const policy = featurePolicies[feature];
  if (freshness === "stale") return { state: "stale", reason: "evidence_stale" };
  if (freshness === "unavailable") return { state: "unavailable", reason: "cloud_unavailable" };
  if (freshness !== "fresh") return { state: "unknown", reason: "evidence_missing" };
  if (context.mode === null) return { state: "unknown", reason: "mode_unknown" };
  if (context.mode !== "nat" && !policy.bridge) {
    return { state: "unavailable", reason: "bridge_mode" };
  }
  if (policy.plus && feature !== "backupInternet") {
    if (context.plan === "free") return { state: "unavailable", reason: "plus_required" };
    if (context.plan !== "plus") return { state: "unknown", reason: "plan_unknown" };
  }
  if (policy.plus && facts.entitlement === "denied") {
    return { state: "unavailable", reason: "entitlement_denied" };
  }
  if (facts.support === "unsupported") return { state: "unavailable", reason: "unsupported" };
  if (facts.modelApplicability === "unsupported") return { state: "unavailable", reason: "model_unsupported" };
  if (facts.firmwareApplicability === "unsupported") return { state: "unavailable", reason: "firmware_unsupported" };
  if (facts.support !== "supported") return { state: "unknown", reason: "support_unknown" };
  if ((policy.modelEvidence || facts.modelApplicability === "unknown") && facts.modelApplicability !== "supported") {
    return { state: "unknown", reason: "model_unknown" };
  }
  if (facts.firmwareApplicability === "unknown") return { state: "unknown", reason: "firmware_unknown" };
  if (policy.plus && facts.entitlement !== "allowed") return { state: "unknown", reason: "entitlement_unknown" };
  return { state: "available", reason: "eligible" };
}

function operation(
  context: NetworkCapabilityContext,
  access: Access | undefined,
  evidence: OperationEvidence | undefined,
  kind: "read" | "write",
): CapabilityDecision {
  if (access === "denied" || (kind === "write" && context.role === "restricted")) {
    return { state: "unavailable", reason: "access_denied" };
  }
  if (kind === "write" && context.role === "unknown") return { state: "unknown", reason: "role_unknown" };
  if (access !== "allowed") return { state: "unknown", reason: "access_unknown" };
  const expectedEvidence = context.evidenceSource === "provider" ? "verified" : "demo";
  if (evidence !== expectedEvidence) return { state: "unknown", reason: "operation_unverified" };
  return { state: "available", reason: "eligible" };
}

export function resolveNetworkCapabilities(observation: NetworkCapabilityObservation): NetworkCapabilities {
  const { features: observedFeatures, freshness, ...context } = observation;
  const features = {} as NetworkCapabilities["features"];
  for (const feature of Object.keys(featurePolicies) as CapabilityFeature[]) {
    const facts = observedFeatures[feature] ?? {};
    const decision = eligibility(context, freshness, feature, facts);
    features[feature] = decision.state === "available"
      ? {
          read: operation(context, facts.readAccess, facts.readOperation, "read"),
          write: operation(context, facts.writeAccess, facts.writeOperation, "write"),
        }
      : { read: decision, write: decision };
  }
  return { ...context, features };
}

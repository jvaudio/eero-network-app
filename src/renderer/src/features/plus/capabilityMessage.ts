import type { CapabilityDecision } from "../../../../core/capabilities";

export function capabilityMessage(decision: CapabilityDecision, action: "Reading" | "Editing") {
  switch (decision.reason) {
    case "eligible": return null;
    case "plus_required": return "This feature requires eero Plus.";
    case "bridge_mode": return "This feature requires eero to manage the network.";
    case "access_denied": return `${action} requires additional network permissions.`;
    case "operation_unverified": return `${action} requires a verified eero interface.`;
    case "entitlement_denied": return "This feature is unavailable with the current subscription.";
    case "evidence_stale": return "Capability information has expired. Check again for current access.";
    case "cloud_unavailable": return "Capability information is unavailable while the eero service cannot be reached.";
    case "unsupported":
    case "model_unsupported":
    case "firmware_unsupported": return "This feature is unsupported on this network.";
    default: return `${action} is unavailable until this network’s eligibility can be verified.`;
  }
}

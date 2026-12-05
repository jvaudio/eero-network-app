import { resolveNetworkCapabilities, type CapabilityPlan, type FeatureObservation } from "../../capabilities";
import type { PlusNetworkStatus } from "../../plus";
import type { RawNetwork, RawPermissions } from "../raw";
import { mapNetwork, mapRole } from "./network";

function planFor(raw: RawNetwork | null): CapabilityPlan {
  const status = typeof raw?.premium_status === "string" ? raw.premium_status.toLowerCase() : "";
  const tier = typeof raw?.premium_details?.tier === "string" ? raw.premium_details.tier.toLowerCase() : "";
  if (status === "inactive" && (tier === "" || tier === "plus")) return "free";
  if ((status === "active" || status === "trialing") && tier === "plus") return "plus";
  return "unknown";
}

export function mapPlusNetworkStatus(id: string, raw: RawNetwork | null, permissions: RawPermissions | null): PlusNetworkStatus {
  const role = mapRole(permissions?.role) ?? (permissions?.permissions?.network?.read === false ? "restricted" : "unknown");
  const network = raw ? mapNetwork(raw, { id, role: mapRole(permissions?.role) }) : null;
  const gateway = Array.isArray(raw?.eeros?.data)
    ? raw.eeros.data.find((node) => node?.gateway === true) ?? raw.eeros.data.find((node) => node?.is_primary_node === true)
    : undefined;
  const plan = planFor(raw);
  const read = permissions?.permissions?.network?.read;
  const readAccess = read === true ? "allowed" : read === false ? "denied" : "unknown";
  const capability = (key: string): FeatureObservation["support"] => {
    const flag = network?.capabilities[key];
    return flag === true ? "supported" : flag === false ? "unsupported" : "unknown";
  };
  // The documented entitlement endpoint is reference-grade. It does not
  // establish operation permissions or turn a provider write on.
  const paidStatus = (key: string, setting: unknown): FeatureObservation => ({
    support: capability(key),
    readAccess,
    entitlement: plan === "plus" && capability(key) === "supported" ? "allowed" : "unknown",
    readOperation: typeof setting === "boolean" ? "verified" : "unverified",
    writeOperation: "unverified",
  });
  const ddns = raw?.ddns?.enabled;
  const backup = raw?.backup_internet_enabled;
  // Treat DDNS status in bridge mode as ambiguous given eero's conflicting documentation.
  const ddnsStatus = network?.connectionMode === "nat" ? ddns : undefined;
  const results = resolveNetworkCapabilities({
    networkId: id,
    role,
    plan,
    mode: network?.connectionMode ?? null,
    gatewayModel: typeof gateway?.model === "string" ? gateway.model : null,
    gatewayFirmware: typeof gateway?.os_version === "string" ? gateway.os_version : null,
    evidenceSource: "provider",
    freshness: !network ? "unavailable" : network.status === "offline" ? "stale" : "fresh",
    features: {
      usage: { support: capability("device_usage"), readAccess, readOperation: "verified" },
      historicalUsage: { support: capability("historical_usage"), readAccess },
      contentFilters: { support: capability("unified_content_filters"), readAccess },
      domainLists: { support: capability("allow_block_edit"), readAccess },
      advancedSecurity: { support: capability("dnsfilter_threat_categories"), readAccess },
      adBlocking: { support: capability("ad_block"), readAccess },
      ddns: paidStatus("ddns_enabled", ddnsStatus),
      radioAnalytics: { readAccess },
      backupInternet: paidStatus("backup_access_point", backup),
    },
  });
  return {
    ...results,
    settings: {
      advancedSecurity: null,
      adBlocking: null,
      ddns: results.features.ddns.read.state === "available" && typeof ddnsStatus === "boolean" ? ddnsStatus : null,
      backupInternet: results.features.backupInternet.read.state === "available" && typeof backup === "boolean" ? backup : null,
    },
  };
}

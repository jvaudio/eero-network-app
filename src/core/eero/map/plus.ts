import { resolveNetworkCapabilities, type CapabilityPlan, type FeatureObservation, type NetworkCapabilityObservation } from "../../capabilities";
import type { PlusNetworkStatus } from "../../plus";
import type { RawNetwork, RawPermissions } from "../raw";
import { mapNetwork, mapRole } from "./network";

export type RawPlusEntitlements = {
  entitlements?: { state?: string }[];
  features?: Record<string, { capability?: { capable?: boolean } }>;
};

export type RawPlusSecurity = {
  dns_policies?: { block_malware?: boolean; ad_block?: boolean };
  ad_block_settings?: { enabled?: boolean };
};

export type PlusReadEvidence = {
  active: boolean;
  historicalUsage?: boolean;
  advancedSecurity?: boolean;
  adBlocking?: boolean;
  security?: RawPlusSecurity | null;
  securityDenied?: boolean;
  auxiliary?: {
    ddns?: boolean;
    radioAnalytics?: boolean;
    backupInternet?: boolean;
    backupConfig?: boolean;
    backupDenied?: boolean;
  };
};

const observedBoolean = (value: unknown) => typeof value === "boolean" ? value : null;

function planFor(raw: RawNetwork | null): CapabilityPlan {
  const status = typeof raw?.premium_status === "string" ? raw.premium_status.toLowerCase() : "";
  const tier = typeof raw?.premium_details?.tier === "string" ? raw.premium_details.tier.toLowerCase() : "";
  if (status === "inactive" && (tier === "" || tier === "plus")) return "free";
  if ((status === "active" || status === "trialing") && tier === "plus") return "plus";
  return "unknown";
}

export function mapPlusNetworkStatus(id: string, raw: RawNetwork | null, permissions: RawPermissions | null, evidence?: PlusReadEvidence): PlusNetworkStatus {
  const role = mapRole(permissions?.role) ?? (permissions?.permissions?.network?.read === false ? "restricted" : "unknown");
  const network = raw ? mapNetwork(raw, { id, role: mapRole(permissions?.role) }) : null;
  const gateway = Array.isArray(raw?.eeros?.data)
    ? raw.eeros.data.find((node) => node?.gateway === true) ?? raw.eeros.data.find((node) => node?.is_primary_node === true)
    : undefined;
  const plan = planFor(raw);
  const read = permissions?.permissions?.network?.read;
  const readAccess: FeatureObservation["readAccess"] = read === true ? "allowed" : read === false ? "denied" : "unknown";
  const capability = (key: string): FeatureObservation["support"] => {
    const flag = network?.capabilities[key];
    return flag === true ? "supported" : flag === false ? "unsupported" : "unknown";
  };
  // Preserve the established eligibility model for embedded DDNS and backup state.
  const paidStatus = (key: string, setting: unknown): FeatureObservation => ({
    support: capability(key),
    readAccess,
    entitlement: plan === "plus" && capability(key) === "supported" ? "allowed" : "unknown",
    readOperation: typeof setting === "boolean" ? "verified" : "unverified",
    writeOperation: "unverified",
  });
  const ddns = raw?.ddns?.enabled;
  const embeddedBackup = observedBoolean(raw?.backup_internet_enabled);
  const dedicatedBackup = observedBoolean(evidence?.auxiliary?.backupConfig);
  const backup = embeddedBackup !== null && dedicatedBackup !== null && embeddedBackup !== dedicatedBackup
    ? null : dedicatedBackup ?? embeddedBackup;
  // Treat DDNS status in bridge mode as ambiguous given eero's conflicting documentation.
  const ddnsStatus = network?.connectionMode === "nat" ? ddns : undefined;
  const observation: NetworkCapabilityObservation = {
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
  };
  const results = resolveNetworkCapabilities(observation);
  const advancedSecurity = observedBoolean(evidence?.security?.dns_policies?.block_malware);
  const ads = observedBoolean(evidence?.security?.ad_block_settings?.enabled);
  const dnsAds = observedBoolean(evidence?.security?.dns_policies?.ad_block);
  const adBlocking = dnsAds === null || dnsAds === ads ? ads : null;
  if (evidence?.active) {
    // Feature-specific grants can be known even when the subscription tier label is generic.
    const securityAccess = evidence.securityDenied ? "denied" : readAccess;
    const paidRead = (support: FeatureObservation["support"], grant: boolean | undefined, verified: boolean, access = readAccess): FeatureObservation => ({
      support,
      entitlement: grant === true ? "allowed" : grant === false ? "denied" : "unknown",
      readAccess: access,
      readOperation: verified ? "verified" : "unverified",
    });
    const adSupport = [capability("ad_block"), capability("ad_block_viewable")];
    const paid = resolveNetworkCapabilities({
      ...observation,
      plan: "plus",
      features: {
        historicalUsage: paidRead(capability("historical_usage"), evidence.historicalUsage, true),
        advancedSecurity: paidRead(capability("dnsfilter_threat_categories"),
          evidence.advancedSecurity ?? (advancedSecurity !== null || evidence.securityDenied ? true : undefined), advancedSecurity !== null, securityAccess),
        adBlocking: paidRead(adSupport.includes("unsupported") ? "unsupported" : adSupport.every(flag => flag === "supported") ? "supported" : "unknown",
          evidence.adBlocking, adBlocking !== null, securityAccess),
      },
    });
    results.features.historicalUsage = paid.features.historicalUsage;
    results.features.advancedSecurity = paid.features.advancedSecurity;
    results.features.adBlocking = paid.features.adBlocking;
    const auxiliary = evidence.auxiliary;
    if (auxiliary) {
      const hasWifiEero = Array.isArray(raw?.eeros?.data) && raw.eeros.data.some((node) => node?.radio_channel_stats &&
        Object.keys(node.radio_channel_stats).length > 0);
      const extra = resolveNetworkCapabilities({
        ...observation,
        plan: "plus",
        features: {
          ddns: paidRead(capability("ddns_enabled"), auxiliary.ddns, typeof ddnsStatus === "boolean"),
          backupInternet: paidRead(capability("backup_access_point"), auxiliary.backupInternet, backup !== null,
            auxiliary.backupDenied ? "denied" : readAccess),
          radioAnalytics: {
            ...paidRead(auxiliary.radioAnalytics === true ? "supported" : "unknown", auxiliary.radioAnalytics, true),
            modelApplicability: hasWifiEero ? "supported" : "unknown",
          },
        },
      });
      results.features.ddns = extra.features.ddns;
      results.features.backupInternet = extra.features.backupInternet;
      results.features.radioAnalytics = extra.features.radioAnalytics;
    }
  }
  return {
    ...results,
    settings: {
      advancedSecurity: results.features.advancedSecurity.read.state === "available" ? advancedSecurity : null,
      adBlocking: results.features.adBlocking.read.state === "available" ? adBlocking : null,
      ddns: results.features.ddns.read.state === "available" && typeof ddnsStatus === "boolean" ? ddnsStatus : null,
      backupInternet: results.features.backupInternet.read.state === "available" && typeof backup === "boolean" ? backup : null,
    },
  };
}

import { BackendError } from "../backend";
import { resolveNetworkCapabilities, type CapabilityDecision, type FeatureObservation } from "../capabilities";
import { exportDomainList, MAX_DOMAIN_LIST_ROWS } from "../domainLists";
import type { PlusDomainList, PlusNetworkStatus, PlusProfilePolicy } from "../plus";
import type { NetworkData } from "./fixtures";

type SecurityFeature = "advancedSecurity" | "adBlocking";
type SecuritySettings = Record<SecurityFeature, boolean>;

const demoRead: FeatureObservation = {
  entitlement: "allowed",
  support: "supported",
  readAccess: "allowed",
  readOperation: "demo",
};
const demoWrite: FeatureObservation = {
  ...demoRead,
  writeAccess: "allowed",
  writeOperation: "demo",
};
const unverifiedRead: FeatureObservation = { ...demoRead, readOperation: "unverified" };

export function demoPlusStatus(data: NetworkData, security: SecuritySettings): PlusNetworkStatus {
  const { network } = data;
  const gateway = data.eeros.find((eero) => eero.isGateway);
  // Stable fixture IDs preserve the demonstration when the SSID or nickname changes.
  const plan = network.id === "5130264" ? "free" : "plus";
  const role = data.permissions.role ?? "unknown";
  const managed = role === "owner" ? demoWrite : { ...demoRead, writeAccess: "denied" as const };
  const capabilities = resolveNetworkCapabilities({
    networkId: network.id,
    role,
    plan,
    mode: network.connectionMode,
    gatewayModel: gateway?.model ?? null,
    gatewayFirmware: gateway?.firmware ?? null,
    evidenceSource: "demo",
    freshness: network.status === "offline" ? "stale" : "fresh",
    features: {
      usage: demoRead,
      historicalUsage: demoRead,
      contentFilters: managed,
      domainLists: managed,
      advancedSecurity: managed,
      adBlocking: managed,
      ddns: demoRead,
      radioAnalytics: data.eeros.some((eero) => eero.radios.length > 0)
        ? { ...demoRead, modelApplicability: "supported" } : unverifiedRead,
      backupInternet: demoRead,
    },
  });
  const { features } = capabilities;
  return {
    ...capabilities,
    settings: {
      advancedSecurity: features.advancedSecurity.read.state === "available" ? security.advancedSecurity : null,
      adBlocking: features.adBlocking.read.state === "available" ? security.adBlocking : null,
      ddns: features.ddns.read.state === "available" ? false : null,
      backupInternet: features.backupInternet.read.state === "available" ? false : null,
    },
  };
}

export function requireDemoPlus(decision: CapabilityDecision): void {
  if (decision.state !== "available") {
    throw new BackendError("eero_error", `This demo feature is unavailable (${decision.reason}).`, { status: 403 });
  }
}

export function updateDemoPlusDomain(
  policy: PlusProfilePolicy,
  list: PlusDomainList,
  input: string,
  present: boolean,
): void {
  const domain = exportDomainList([input]);
  if (!domain) throw new BackendError("bad_params", "Enter a plain domain such as example.com.");
  const entries = policy[list];
  const index = entries.indexOf(domain);
  if (!present) {
    if (index !== -1) entries.splice(index, 1);
    return;
  }
  if (index !== -1) return;
  const opposite = policy[list === "allow" ? "block" : "allow"];
  if (opposite.includes(domain)) {
    throw new BackendError("eero_error", "Remove the domain from the opposite list first.", { status: 409 });
  }
  if (entries.length >= MAX_DOMAIN_LIST_ROWS) {
    throw new BackendError("eero_error", "This domain list already has 1,000 entries.", { status: 400 });
  }
  entries.push(domain);
}

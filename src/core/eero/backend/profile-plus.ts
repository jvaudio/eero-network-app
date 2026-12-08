import type { ProfileBackend } from "../../backend";
import type { CapabilityDecision } from "../../capabilities";
import { previewDomainList } from "../../domainLists";
import { BackendError, CommandError } from "../../errors";
import { PLUS_CATEGORIES, type PlusCategory, type PlusProfileCapabilities } from "../../plus";
import { networkPath, resolveUrl } from "../urls";
import { fetchNetwork, fetchPermissions, fetchPlusEntitlements } from "./network";
import type { EeroContext } from "./index";

const categoryFields: Record<PlusCategory, string> = {
  adult: "block_pornographic_content", illegal: "block_illegal_content", violent: "block_violent_content",
  shopping: "block_shopping_content", social: "block_social_content", messaging: "block_messaging_content",
  streaming: "block_streaming_content", gaming: "block_gaming_content", safe_search: "safe_search_enabled",
  youtube_restricted: "youtube_restricted",
};

type RawList = { allowed_list?: unknown[]; blocked_list?: unknown[] };
type RawPolicy = {
  unified_content_filters?: { dns_policies?: Record<string, unknown> };
  advanced_content_filters?: RawList;
};

const available = { state: "available", reason: "eligible" } as const;
const denied = { state: "unavailable", reason: "access_denied" } as const;
const unknown = { state: "unknown", reason: "evidence_missing" } as const;
const unavailable = (choice: CapabilityDecision): PlusProfileCapabilities => ({
  contentFilters: { read: choice, write: choice }, domainLists: { read: choice, write: choice },
});

function normalizedDomain(value: unknown): string | null {
  if (typeof value !== "string" || /[\r\n]/.test(value)) return null;
  return previewDomainList({ text: value }).rows[0]?.domain ?? null;
}

function readList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((domain) => typeof domain !== "string")) return null;
  // Keep provider-reported entries that fall outside this app's import syntax.
  return [...new Set(value.map((domain: string) => normalizedDomain(domain) ?? domain))];
}

type ProfilePlus = Pick<ProfileBackend, "plusCapabilities" | "plusPolicy" | "setPlusCategory" | "setPlusDomain">;

export function profilePlus(ctx: EeroContext): ProfilePlus {
  const { client } = ctx;
  const get = <T>(path: string) => client.request<T>({ method: "GET", path, share: false });
  const policyPath = (net: string, id: string) => networkPath(net, `dns_policies/profiles/${id}`);
  const requireScope = (net: string, id: string) => {
    if (!/^\d+$/.test(net) || !/^\d+$/.test(id)) throw new BackendError("bad_params", "Choose a profile on this eero network.");
  };

  function matchesResource(value: unknown, expected: string) {
    if (typeof value !== "string") return false;
    try {
      const url = resolveUrl(value, client.origin);
      return !url.search && !url.hash && url.pathname === expected;
    } catch { return false; }
  }

  return {
    async plusCapabilities(net) {
      if (!/^\d+$/.test(net)) return unavailable(unknown);
      const [network, permission] = await Promise.all([fetchNetwork(ctx, net, true), fetchPermissions(ctx, net, true)]);
      if (!matchesResource(network.url, networkPath(net))) return unavailable(unknown);
      if (network.status === "red" || network.status === "offline") return unavailable({ state: "stale", reason: "evidence_stale" });
      if (!network.connection?.mode) return unavailable({ state: "unknown", reason: "mode_unknown" });
      if (network.connection.mode !== "nat") return unavailable({ state: "unavailable", reason: "bridge_mode" });
      if (typeof network.premium_status === "string" && network.premium_status.toLowerCase() === "inactive") {
        return unavailable({ state: "unavailable", reason: "plus_required" });
      }

      const rights = permission?.permissions;
      const role = permission?.role;
      const owner = role === "network-owner" || role === "owner";
      const profileRights = rights?.profiles ?? rights?.profile;
      if (rights?.network?.read !== true || rights.profiles?.read === false || rights.profile?.read === false ||
          (!owner && profileRights?.read !== true)) return unavailable(permission ? denied : unknown);

      const writable = owner && rights.network.update === true && rights.profiles?.update !== false && rights.profile?.update !== false;
      const featureKeys = {
        contentFilters: ["unified_content_filters"],
        domainLists: ["allow_block_edit", "dnsfilter_allowlist", "dnsfilter_blocklist"],
      } as const;
      const supported = (keys: readonly string[]) => keys.every((key) => network.capabilities?.[key]?.capable === true);
      if (Object.values(featureKeys).every((keys) => !supported(keys))) {
        const unavailableFlag = (keys: readonly string[]) => {
          const read = keys.some((key) => network.capabilities?.[key]?.capable === false)
            ? { state: "unavailable", reason: "unsupported" } as const : unknown;
          return { read, write: read };
        };
        return { contentFilters: unavailableFlag(featureKeys.contentFilters), domainLists: unavailableFlag(featureKeys.domainLists) };
      }

      let features;
      try {
        features = await fetchPlusEntitlements(ctx, net);
      } catch (error) {
        if (error instanceof BackendError && [402, 403, 404].includes(error.detail?.status ?? 0)) return unavailable(denied);
        throw error;
      }
      const active = Array.isArray(features?.entitlements) && features.entitlements.some((item) =>
        typeof item?.state === "string" && ["active", "trialing"].includes(item.state.toLowerCase()));
      const decision = (feature: string, keys: readonly string[]) => {
        const entitlement = features?.features?.[feature]?.capability?.capable;
        const flags = keys.map((key) => network.capabilities?.[key]?.capable);
        const read: CapabilityDecision = entitlement === false ? { state: "unavailable", reason: "entitlement_denied" }
          : flags.includes(false) ? { state: "unavailable", reason: "unsupported" }
          : active && entitlement === true && flags.every((flag) => flag === true) ? available : unknown;
        return { read, write: read.state !== "available" ? read : writable ? available : denied };
      };
      return {
        contentFilters: decision("content_filter", featureKeys.contentFilters),
        domainLists: decision("block_and_allow_sites", featureKeys.domainLists),
      };
    },

    async plusPolicy(net, id) {
      requireScope(net, id);
      const raw = await get<RawPolicy>(policyPath(net, id));
      const flags = raw?.unified_content_filters?.dns_policies;
      const categories = flags && PLUS_CATEGORIES.every((category) => typeof flags[categoryFields[category]] === "boolean")
        ? PLUS_CATEGORIES.filter((category) => flags[categoryFields[category]] === true) : null;
      const allow = readList(raw?.advanced_content_filters?.allowed_list);
      const block = readList(raw?.advanced_content_filters?.blocked_list);
      return { categories, lists: allow && block ? { allow, block } : null };
    },

    async setPlusCategory(net, id, category, enabled) {
      requireScope(net, id);
      await client.request({ method: "POST", path: policyPath(net, id), encoding: "json", body: { [categoryFields[category]]: enabled } });
    },

    async setPlusDomain(net, id, list, domain, present) {
      requireScope(net, id);
      if (normalizedDomain(domain) !== domain) throw new BackendError("bad_params", "Enter a normalized domain.");
      const ref = networkPath(net, `profiles/${id}`);
      const suffix = list === "allow" ? "allowed" : "blocked";
      const aggregatePath = networkPath(net, "dns_policies/advanced_content_filter");
      const verify = (raw: RawList, expected: boolean) => {
        if (!Array.isArray(raw?.allowed_list) || !Array.isArray(raw?.blocked_list)) {
          throw new BackendError("eero_error", "Could not verify the scope of the domain rules.");
        }
        const selected = suffix === "allowed" ? raw.allowed_list : raw.blocked_list;
        const opposite = suffix === "allowed" ? raw.blocked_list : raw.allowed_list;
        const matches = (row: unknown) => normalizedDomain(typeof row === "string" ? row : (row as { domain_name?: unknown } | null)?.domain_name) === domain;
        const entries = selected.filter(matches);
        const sameScope = entries.every((row) => {
          const entry = row as { applied_to_network?: unknown; profile_list?: { profile_url?: unknown }[] };
          return entry.applied_to_network === false && Array.isArray(entry.profile_list) && entry.profile_list.length === 1 &&
            matchesResource(entry.profile_list[0]?.profile_url, ref);
        });
        return sameScope && !opposite.some(matches) && entries.length === (expected ? 1 : 0);
      };
      if (!verify(await get<RawList>(aggregatePath), !present)) {
        throw new CommandError("access_denied", "The domain’s scope cannot be verified for this profile. Check the existing rule in eero first.");
      }
      await client.request({ method: "PUT", path: policyPath(net, suffix), encoding: "json",
        body: { domain, profiles: [ref], ...(present ? {} : { is_delete: true }) } });
      if (!verify(await get<RawList>(aggregatePath), present)) {
        throw new BackendError("eero_error", "Could not verify the updated domain rule’s profile scope.");
      }
    },
  };
}

/**
 * eero backend, network area: the account's networks, one network, its
 * health (derived from `GET {net}`, no extra calls) and the signed-in user's
 * permissions, restarting every eero (`POST resources.reboot`) and the
 * network nickname (M6.9: `PUT {net}/label?labelType=specialMarket`, form
 * `label`, eero's Android client as Eeronaut quotes it; an empty label
 * clears it). See docs/architecture/commands.md (network) and
 * docs/eero-api/endpoints.md section 20.
 */

import type { SiteOperationsBackend } from "../../backend";
import { BackendError, CommandError } from "../../errors";
import type * as M from "../../model";
import type { SiteHealthDetail } from "../../ops/sites";
import { mapHealth, mapNetwork, mapNetworkSummary, mapPermissions, roleFor, toIso, unknownNetworkSummary } from "../map/network";
import { asList, type RawAccount, type RawAccountNetworkRef, type RawNetwork, type RawPermissions } from "../raw";
import { mapPlusNetworkStatus } from "../map/plus";
import { idFromUrl, Links, networkPath, resolveUrl } from "../urls";
import type { EeroArea, EeroContext } from "./index";

const linksByContext = new WeakMap<EeroContext, Links>();

/**
 * Network links eero handed back (`url`, `resources.*`), shared by the
 * network and internet areas of one backend. Keys: `net:{id}` and
 * `net:{id}.{resource}`.
 */
export function networkLinks(ctx: EeroContext): Links {
  let links = linksByContext.get(ctx);
  if (!links) {
    links = new Links();
    linksByContext.set(ctx, links);
  }
  return links;
}

/** `GET {net}`, remembering its url and resources. */
export async function fetchNetwork(ctx: EeroContext, id: M.Id): Promise<RawNetwork> {
  const links = networkLinks(ctx);
  const raw = await ctx.client.request<RawNetwork | null>({ method: "GET", path: links.get(`net:${id}`, networkPath(id)) });
  if (!raw || typeof raw !== "object") throw new BackendError("eero_error", "eero sent no data for this network.");
  links.set(`net:${id}`, raw.url);
  links.addResources(`net:${id}`, raw.resources);
  return raw;
}

/** `GET {net}/permissions`, or null when eero refuses (older firmware, some roles). */
async function fetchPermissions(ctx: EeroContext, id: M.Id): Promise<RawPermissions | null> {
  const links = networkLinks(ctx);
  try {
    const path = links.get(`net:${id}.permissions`, `${links.get(`net:${id}`, networkPath(id))}/permissions`);
    return (await ctx.client.request<RawPermissions | null>({ method: "GET", path })) ?? null;
  } catch (err) {
    if (err instanceof BackendError && err.code === "eero_error") return null;
    throw err;
  }
}

/** Network refs from the account, else from `GET /2.2/networks`. */
async function networkRefs(ctx: EeroContext): Promise<{ account: RawAccount | null; refs: RawAccountNetworkRef[] }> {
  const account = await ctx.client.request<RawAccount | null>({ method: "GET", path: "/2.2/account" });
  let refs = asList<RawAccountNetworkRef>(account?.networks).filter((r) => typeof r.url === "string");
  if (refs.length === 0) refs = asList<RawAccountNetworkRef>(await ctx.client.request({ method: "GET", path: "/2.2/networks" }), "networks").filter((r) => typeof r.url === "string");
  return { account: account ?? null, refs };
}

function siteLink(target: string, origin: string): { id: string; path: string } | undefined {
  try {
    const url = resolveUrl(target, origin);
    if (url.search || url.hash || !/^\/2\.[234]\/(?:networks)\/[^/]+\/?$/.test(url.pathname)) return undefined;
    const id = idFromUrl(url.pathname);
    if (id && !/[\\/]/.test(id)) return { id, path: url.href };
  } catch {
    // Ignore a malformed or foreign ref without losing the other memberships.
  }
  return undefined;
}

const nonEmptyText = (value: unknown): string | null => (typeof value === "string" ? value.trim() || null : null);

export function siteOperations(ctx: EeroContext): SiteOperationsBackend {
  let accountId: string | null = null;
  let authorized = new Map<string, { path: string }>();
  let generation = 0;
  const denied = () => new CommandError("access_denied", "This site is no longer authorized.");

  return {
    async membership(signal) {
      const ticket = ++generation;
      try {
        // Read completed membership afresh, sharing only a request already in flight.
        const account = await ctx.client.request<RawAccount | null>({
          method: "GET", path: "/2.2/account", share: false, signal,
        });
        const refs = account?.networks?.data;
        if (!Array.isArray(refs)) throw new BackendError("eero_error", "eero did not send account site membership.");
        if (ticket !== generation) throw new BackendError("eero_error", "Site membership was superseded.");
        const owner = nonEmptyText(account?.log_id);
        const next = new Map<string, { path: string }>();
        const sites = [];
        for (const ref of refs) {
          if (typeof ref?.url !== "string") continue;
          if (ref.access_expires_on != null) {
            const expires = toIso(ref.access_expires_on);
            if (expires === null || Date.parse(expires) <= Date.now()) continue;
          }
          const link = siteLink(ref.url, ctx.client.origin);
          if (!link) continue;
          const { id, path } = link;
          if (next.has(id)) continue;
          const grant = owner === accountId ? authorized.get(id) : undefined;
          next.set(id, grant?.path === path ? grant : { path });
          const name = nonEmptyText(ref.nickname_label) ?? nonEmptyText(ref.name) ?? id;
          sites.push({ id, name });
        }
        accountId = owner;
        authorized = next;
        return { accountId, sites };
      } catch (error) {
        if (ticket === generation) {
          accountId = null;
          authorized.clear();
        }
        throw error;
      }
    },

    async read(siteId, signal) {
      const grant = authorized.get(siteId);
      if (!grant) throw denied();
      let raw: RawNetwork | null;
      try {
        raw = await ctx.client.request<RawNetwork | null>({ method: "GET", path: grant.path, signal, share: false });
      } catch (error) {
        if (error instanceof BackendError && (error.detail?.status === 403 || error.code === "not_signed_in")) {
          if (authorized.get(siteId) === grant) authorized.delete(siteId);
          throw denied();
        }
        throw error;
      }
      if (authorized.get(siteId) !== grant) throw denied();
      if (!raw || typeof raw !== "object" || (raw.url && idFromUrl(raw.url) !== siteId)) {
        throw new BackendError("eero_error", "eero sent no data for this network.");
      }

      const mapped = mapHealth(raw);
      const nodes = Array.isArray(raw.eeros?.data) ? raw.eeros.data : null;
      const gateway = nodes?.find((eero) => eero.gateway === true) ?? nodes?.find((eero) => eero.is_primary_node === true);
      const problems: SiteHealthDetail[] = [];
      if (mapped.internet.ispUp === false || mapped.internet.status === "offline") {
        problems.push({ id: "internet-offline", label: "Internet offline" });
      }
      for (const eero of mapped.eeros) {
        if (!eero.id) continue;
        if (eero.status === "offline") problems.push({ id: `offline:${eero.id}`, label: "eero offline", deviceId: eero.id });
        if (eero.weakLink) problems.push({ id: `weak-link:${eero.id}`, label: "Weak mesh link", deviceId: eero.id });
      }
      let health: Awaited<ReturnType<SiteOperationsBackend["read"]>>["health"];
      if (mapped.status === "online") health = problems.length ? "degraded" : "healthy";
      else health = mapped.status === "updating" ? "degraded" : mapped.status;
      return {
        health,
        firmware: nonEmptyText(gateway?.os_version),
        recentIncidents: null,
        problems: problems.length || (nodes !== null && mapped.internet.status !== "unknown") ? problems : null,
        connectionMode: mapNetwork(raw, { id: siteId, role: null }).connectionMode,
      };
    },
  };
}

export const network: EeroArea<"network"> = (ctx) => {
  const links = networkLinks(ctx);

  return {
    async list() {
      const { account, refs } = await networkRefs(ctx);
      return Promise.all(
        refs.map(async (ref): Promise<M.NetworkSummary> => {
          const id = idFromUrl(ref.url ?? "");
          links.set(`net:${id}`, ref.url);
          const [raw, perms] = await Promise.all([
            fetchNetwork(ctx, id).catch((err: unknown) => {
              // One unreachable network must not hide the others.
              if (err instanceof BackendError && err.code === "eero_error") return null;
              throw err;
            }),
            fetchPermissions(ctx, id),
          ]);
          const role = roleFor(perms, account);
          return raw
            ? mapNetworkSummary(raw, { id, role, name: ref.name, nickname: ref.nickname_label })
            : unknownNetworkSummary(id, ref.name ?? null, ref.nickname_label ?? null, role);
        }),
      );
    },

    async get(id) {
      const [raw, perms] = await Promise.all([fetchNetwork(ctx, id), fetchPermissions(ctx, id)]);
      return mapNetwork(raw, { id, role: roleFor(perms, null) });
    },

    async capabilities(id) {
      try {
        const [raw, permissions] = await Promise.all([fetchNetwork(ctx, id), fetchPermissions(ctx, id)]);
        return mapPlusNetworkStatus(id, raw, permissions);
      } catch (err) {
        if (err instanceof BackendError && (err.code === "network_error" || (err.detail?.status ?? 0) >= 500)) {
          return mapPlusNetworkStatus(id, null, null);
        }
        throw err;
      }
    },

    async health(id) {
      return mapHealth(await fetchNetwork(ctx, id));
    },

    async permissions(id) {
      const perms = await fetchPermissions(ctx, id);
      if (!perms) throw new BackendError("eero_error", "eero did not send permissions for this network.");
      return mapPermissions(perms);
    },

    async restart(id) {
      // resources.reboot when GET {net} has been read, else the usual path.
      const base = links.get(`net:${id}`, networkPath(id));
      await ctx.client.request({ method: "POST", path: links.get(`net:${id}.reboot`, `${base}/reboot`), encoding: "empty" });
    },

    async setNickname(id, nickname) {
      const base = links.get(`net:${id}`, networkPath(id));
      await ctx.client.request({ method: "PUT", path: `${base}/label`, query: { labelType: "specialMarket" }, body: { label: nickname ?? "" }, encoding: "form" });
    },
  };
};

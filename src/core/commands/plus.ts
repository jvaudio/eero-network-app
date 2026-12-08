import { z } from "zod";
import type { CapabilityDecision } from "../capabilities";
import { exportDomainList, MAX_DOMAIN_LIST_TEXT_LENGTH, previewDomainList } from "../domainLists";
import { withBoundEeroSession } from "../eero/client";
import { CommandError, toExecuteError } from "../errors";
import { PLUS_CATEGORIES, PLUS_DOMAIN_BATCH_SIZE, type PlusDomainList, type PlusProfileFeature, type PlusProfilePolicy, type PlusProfileRead } from "../plus";
import { type AnyCommand, type CommandContext, defineCommand, ref } from "../spec";
import { radioHistory } from "./plus-radio";

const profile = z.object({ profile: ref("profile") });
const list = z.enum(["allow", "block"]);
const text = z.string().max(MAX_DOMAIN_LIST_TEXT_LENGTH);
const input = profile.extend({ list, text });
export type PlusDomainBatch = { changed: string[]; pending: string[]; notice: string | null };

function requireDemo(ctx: CommandContext) {
  if (ctx.backend.kind !== "demo") {
    throw new CommandError("access_denied", "This control is available in demo mode while the eero write interface is verified.");
  }
}

function requireWrite(decision: CapabilityDecision) {
  if (decision.state !== "available") {
    throw new CommandError("access_denied", `This setting cannot be changed here (${decision.reason}).`);
  }
}

async function readPolicy(ctx: CommandContext, id: string): Promise<PlusProfileRead | null> {
  const backend = ctx.backend.profile;
  if (ctx.backend.kind !== "demo") return await backend.plusPolicy?.(ctx.net, id) ?? null;
  const policy = await backend.demoPlusPolicy?.(ctx.net, id);
  return policy ? { categories: policy.categories, lists: { allow: policy.allow, block: policy.block } } : null;
}

async function profileCapabilities(ctx: CommandContext) {
  if (ctx.backend.kind !== "demo" && ctx.backend.profile.plusCapabilities) {
    return { features: await ctx.backend.profile.plusCapabilities(ctx.net), evidenceSource: "provider" as const };
  }
  return ctx.backend.network.capabilities(ctx.net);
}

const missingPolicy = { state: "unknown", reason: "evidence_missing" } as const;
const requirePolicy = (choice: { read: CapabilityDecision; write: CapabilityDecision }, present: boolean) =>
  choice.read.state === "available" && !present ? { read: missingPolicy, write: missingPolicy } : choice;

function opposite(list: PlusDomainList): PlusDomainList {
  return list === "allow" ? "block" : "allow";
}

function preview(text: string, list: PlusDomainList, policy: PlusProfileRead["lists"], importRules = false) {
  return previewDomainList({ text, existing: policy?.[list], opposite: policy?.[opposite(list)], importRules });
}

async function writeProfile(ctx: CommandContext, ref: string, feature: PlusProfileFeature) {
  const capabilities = await profileCapabilities(ctx);
  requireWrite(capabilities.features[feature].write);
  const id = await ctx.resolve("profile", ref);
  const policy = await readPolicy(ctx, id);
  if (!policy || (feature === "contentFilters" ? !policy.categories : !policy.lists)) {
    throw new CommandError("eero_error", "The current profile policy is unavailable.");
  }
  return { id, policy };
}

async function setDomain(ctx: CommandContext, id: string, list: PlusDomainList, domain: string, present: boolean) {
  const change = ctx.backend.kind === "demo" ? ctx.backend.profile.setDemoPlusDomain : ctx.backend.profile.setPlusDomain;
  if (!change) throw new CommandError("access_denied", "This profile does not support domain changes.");
  await change(ctx.net, id, list, domain, present);
}

const same = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item) => b.includes(item));

async function changeDomains(ctx: CommandContext, profileId: string, list: PlusDomainList, domains: string[], present: boolean): Promise<PlusDomainBatch> {
  const changed: string[] = [];
  for (const domain of domains.slice(0, PLUS_DOMAIN_BATCH_SIZE)) {
    try {
      await setDomain(ctx, profileId, list, domain, present);
      const current = await readPolicy(ctx, profileId);
      if (!current?.lists || current.lists[list].includes(domain) !== present) {
        throw new CommandError("eero_error", present ? "The domain did not appear in the list." : "Could not verify the domain removal.");
      }
      changed.push(domain);
    } catch (err) {
      return { changed, pending: domains.slice(changed.length), notice: toExecuteError(err).message };
    }
  }
  return { changed, pending: domains.slice(changed.length), notice: domains.length > PLUS_DOMAIN_BATCH_SIZE ? "Review the remaining domains before continuing." : null };
}

export const commands: AnyCommand[] = [
  defineCommand({
    id: "plus.network.get",
    label: "eero Plus network status",
    description: "Read eero Plus eligibility and configured status for Advanced Security, Ad Blocking, Dynamic DNS, and Hotspot Backup.",
    params: z.object({}),
    effect: "query",
    topic: "network",
    ttl: 20,
    run: (ctx) => withBoundEeroSession(() => ctx.backend.network.capabilities(ctx.net, "plus")),
  }),
  radioHistory,
  defineCommand({
    id: "plus.profile.get",
    label: "Profile Plus controls",
    description: "Read the availability of content filters and domain lists for a profile, including its policy when readable.",
    params: profile,
    effect: "query",
    topic: "profiles",
    ttl: 20,
    run: (ctx, p) => withBoundEeroSession(async () => {
      const { features, evidenceSource } = await profileCapabilities(ctx);
      const { contentFilters, domainLists } = features;
      const profileId = await ctx.resolve("profile", p.profile);
      const current = contentFilters.read.state === "available" || domainLists.read.state === "available"
        ? await readPolicy(ctx, profileId)
        : null;
      const policy: PlusProfilePolicy | null = current ? {
        categories: contentFilters.read.state === "available" ? current.categories ?? [] : [],
        allow: domainLists.read.state === "available" ? current.lists?.allow ?? [] : [],
        block: domainLists.read.state === "available" ? current.lists?.block ?? [] : [],
      } : null;
      return { networkId: ctx.net, profileId, evidenceSource, capabilities: {
        contentFilters: requirePolicy(contentFilters, !!current?.categories), domainLists: requirePolicy(domainLists, !!current?.lists),
      }, policy };
    }),
  }),
  defineCommand({
    id: "plus.profile.preview",
    label: "Preview profile domain list",
    description: "Preview plain domains or opt into parsing hosts and simple ad-block rules, then compare with the current list when readable.",
    params: input.extend({ importRules: z.boolean().optional() }),
    effect: "query",
    run: (ctx, p) => withBoundEeroSession(async () => {
      const profileId = await ctx.resolve("profile", p.profile);
      const { features } = await profileCapabilities(ctx);
      const policy = features.domainLists.read.state === "available" ? (await readPolicy(ctx, profileId))?.lists ?? null : null;
      const existingText = policy ? exportDomainList(policy[p.list]) : null;
      return { networkId: ctx.net, profileId, list: p.list, ...preview(p.text, p.list, policy, p.importRules), existingText };
    }),
  }),
  defineCommand({
    id: "plus.domains.export",
    label: "Export profile domain list",
    description: "Return the current readable profile list as normalized text, one domain per line.",
    params: profile.extend({ list }),
    effect: "query",
    run: (ctx, p) => withBoundEeroSession(async () => {
      const { features } = await profileCapabilities(ctx);
      if (features.domainLists.read.state !== "available") throw new CommandError("access_denied", "The current domain list is unavailable.");
      const profileId = await ctx.resolve("profile", p.profile);
      const policy = (await readPolicy(ctx, profileId))?.lists;
      if (!policy) throw new CommandError("eero_error", "The current domain list is unavailable.");
      return { networkId: ctx.net, profileId, list: p.list, text: exportDomainList(policy[p.list]) };
    }),
  }),
  defineCommand({
    id: "plus.categories.set",
    label: "Set profile content filters",
    description: "Set the selected profile’s content filters and read back each change. An optional baseline rejects an outdated edit.",
    params: profile.extend({ categories: z.array(z.enum(PLUS_CATEGORIES)).max(PLUS_CATEGORIES.length),
      expected: z.array(z.enum(PLUS_CATEGORIES)).max(PLUS_CATEGORIES.length).optional() }),
    effect: "write",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    run: (ctx, p) => withBoundEeroSession(async () => {
      const { id, policy: baseline } = await writeProfile(ctx, p.profile, "contentFilters");
      const categories = [...new Set(p.categories)];
      let current = baseline.categories!;
      if (p.expected && !same(current, [...new Set(p.expected)])) {
        throw new CommandError("bad_params", "These filters changed since they were opened. Reopen the panel and review them again.");
      }
      if (ctx.backend.kind === "demo") {
        const change = ctx.backend.profile.setDemoPlusCategories;
        if (!change) throw new CommandError("access_denied", "This profile does not support filter changes.");
        await change(ctx.net, id, categories);
        const after = await readPolicy(ctx, id);
        if (!after?.categories) throw new CommandError("eero_error", "Could not verify the selected content filters.");
        current = after.categories;
      } else {
        const change = ctx.backend.profile.setPlusCategory;
        if (!change) throw new CommandError("access_denied", "This profile does not support filter changes.");
        for (const category of PLUS_CATEGORIES) {
          const enabled = categories.includes(category);
          if (current.includes(category) === enabled) continue;
          const expected = enabled ? [...current, category] : current.filter((value) => value !== category);
          await change(ctx.net, id, category, enabled);
          const after = await readPolicy(ctx, id);
          if (!after?.categories || !same(after.categories, expected)) {
            throw new CommandError("eero_error", "Could not verify the filter change. Reopen this panel to review what eero saved.");
          }
          current = after.categories;
        }
      }
      if (!same(current, categories)) {
        throw new CommandError("eero_error", "Could not verify the selected content filters.");
      }
      return { profileId: id, categories: current };
    }),
  }),
  defineCommand({
    id: "plus.domains.apply",
    label: "Import profile domains",
    description: "Add up to 50 valid domains to a profile one at a time. Return verified additions and any domains still pending.",
    params: input,
    effect: "write",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    run: (ctx, p) => withBoundEeroSession(async () => {
      const { id, policy } = await writeProfile(ctx, p.profile, "domainLists");
      const result = preview(p.text, p.list, policy.lists);
      if (result.error) throw new CommandError("bad_params", result.error);
      if (result.rows.some((row) => row.disposition === "invalid" || row.disposition === "conflict")) {
        throw new CommandError("bad_params", "Resolve invalid and conflicting rows in the preview before applying.");
      }
      const pending = result.rows.flatMap((row) => row.disposition === "add" && row.domain ? [row.domain] : []);
      const { changed: added, ...summary } = await changeDomains(ctx, id, p.list, pending, true);
      return { added, ...summary };
    }),
  }),
  defineCommand({
    id: "plus.domains.remove_batch",
    label: "Remove selected profile domains",
    description: "Remove up to 50 selected entries from one profile list and verify each removal.",
    params: profile.extend({ list, domains: z.array(z.string().min(1).max(254)).min(1).max(PLUS_DOMAIN_BATCH_SIZE) }),
    effect: "write",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    run: (ctx, p) => withBoundEeroSession(async () => {
      const { id, policy } = await writeProfile(ctx, p.profile, "domainLists");
      const result = previewDomainList({ text: p.domains.join("\n") });
      if (result.error || result.rows.length !== p.domains.length || p.domains.some((domain) => /[\r\n]/.test(domain)) ||
        result.rows.some((row) => !row.domain)) throw new CommandError("bad_params", "Select valid domains to remove.");
      const domains = [...new Set(result.rows.flatMap((row) => row.domain ? [row.domain] : []))].filter((domain) => policy.lists?.[p.list].includes(domain));
      return changeDomains(ctx, id, p.list, domains, false);
    }),
  }),
  defineCommand({
    id: "plus.domains.remove",
    label: "Remove a profile domain",
    description: "Remove a domain from a profile and verify that it is gone.",
    params: profile.extend({ list, domain: z.string().min(1).max(254) }),
    effect: "write",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    run: (ctx, p) => withBoundEeroSession(async () => {
      const { id, policy } = await writeProfile(ctx, p.profile, "domainLists");
      const rows = previewDomainList({ text: p.domain }).rows;
      const domain = rows.length === 1 ? rows[0]?.domain : null;
      if (!domain || /[\r\n]/.test(p.domain)) throw new CommandError("bad_params", "Enter one valid domain.");
      if (policy.lists?.[p.list].includes(domain)) await setDomain(ctx, id, p.list, domain, false);
      const current = await readPolicy(ctx, id);
      if (!current?.lists || current.lists[p.list].includes(domain)) throw new CommandError("eero_error", "Could not verify the domain removal.");
      return { profileId: id, domain };
    }),
  }),
  defineCommand({
    id: "plus.security.set",
    label: "Set demo security control",
    description: "Change one independently eligible demo security control and read back its enabled state.",
    params: z.object({ feature: z.enum(["advancedSecurity", "adBlocking"]), enabled: z.boolean() }),
    effect: "write",
    backend: "demo",
    gate: { area: "network", bridgeOff: true },
    invalidates: ["network"],
    async run(ctx, p) {
      requireDemo(ctx);
      const status = await ctx.backend.network.capabilities(ctx.net);
      requireWrite(status.features[p.feature].write);
      await ctx.backend.network.setDemoSecurity?.(ctx.net, p.feature, p.enabled);
      const current = await ctx.backend.network.capabilities(ctx.net);
      if (current.settings[p.feature] !== p.enabled) throw new CommandError("eero_error", "Could not verify the security change.");
      return { networkId: ctx.net, feature: p.feature, enabled: p.enabled };
    },
  }),
];

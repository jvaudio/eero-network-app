import { z } from "zod";
import type { CapabilityDecision, CapabilityFeature } from "../capabilities";
import { exportDomainList, MAX_DOMAIN_LIST_TEXT_LENGTH, previewDomainList } from "../domainLists";
import { CommandError, toExecuteError } from "../errors";
import { PLUS_CATEGORIES, type PlusDomainList, type PlusProfilePolicy } from "../plus";
import { type AnyCommand, type CommandContext, defineCommand, ref } from "../spec";

const profile = z.object({ profile: ref("profile") });
const list = z.enum(["allow", "block"]);
const text = z.string().max(MAX_DOMAIN_LIST_TEXT_LENGTH);
const input = profile.extend({ list, text });
const BATCH_SIZE = 50;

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

function readPolicy(ctx: CommandContext, id: string) {
  const backend = ctx.backend.profile;
  return ctx.backend.kind === "demo" && backend.demoPlusPolicy ? backend.demoPlusPolicy(ctx.net, id) : null;
}

function opposite(list: PlusDomainList): PlusDomainList {
  return list === "allow" ? "block" : "allow";
}

function preview(text: string, list: PlusDomainList, policy: PlusProfilePolicy | null) {
  return previewDomainList({ text, existing: policy?.[list], opposite: policy?.[opposite(list)] });
}

async function writeProfile(ctx: CommandContext, ref: string, feature: Extract<CapabilityFeature, "contentFilters" | "domainLists">) {
  requireDemo(ctx);
  const capabilities = await ctx.backend.network.capabilities(ctx.net);
  requireWrite(capabilities.features[feature].write);
  const id = await ctx.resolve("profile", ref);
  const policy = await readPolicy(ctx, id);
  if (!policy) throw new CommandError("eero_error", "The current demo policy is unavailable.");
  return { id, policy };
}

export const commands: AnyCommand[] = [
  defineCommand({
    id: "plus.profile.get",
    label: "Profile Plus controls",
    description: "Read the availability of content filters and domain lists for a profile, including its policy when readable.",
    params: profile,
    effect: "query",
    topic: "profiles",
    ttl: 20,
    async run(ctx, p) {
      const { features } = await ctx.backend.network.capabilities(ctx.net);
      const { contentFilters, domainLists } = features;
      const profileId = await ctx.resolve("profile", p.profile);
      const current = contentFilters.read.state === "available" || domainLists.read.state === "available"
        ? await readPolicy(ctx, profileId)
        : null;
      const policy = current ? {
        categories: contentFilters.read.state === "available" ? current.categories : [],
        allow: domainLists.read.state === "available" ? current.allow : [],
        block: domainLists.read.state === "available" ? current.block : [],
      } : null;
      return { networkId: ctx.net, profileId, capabilities: { contentFilters, domainLists }, policy };
    },
  }),
  defineCommand({
    id: "plus.profile.preview",
    label: "Preview profile domain list",
    description: "Validate and normalize a newline-delimited list, compare with the current list when readable, and export it as text.",
    params: input,
    effect: "query",
    async run(ctx, p) {
      const profileId = await ctx.resolve("profile", p.profile);
      const { features } = await ctx.backend.network.capabilities(ctx.net);
      const policy = features.domainLists.read.state === "available" ? await readPolicy(ctx, profileId) : null;
      const existingText = policy ? exportDomainList(policy[p.list]) : null;
      return { networkId: ctx.net, profileId, list: p.list, ...preview(p.text, p.list, policy), existingText };
    },
  }),
  defineCommand({
    id: "plus.categories.set",
    label: "Set demo content filters",
    description: "Replace the selected content filter categories on a demo profile and read back its resulting policy.",
    params: profile.extend({ categories: z.array(z.enum(PLUS_CATEGORIES)).max(PLUS_CATEGORIES.length) }),
    effect: "write",
    backend: "demo",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    async run(ctx, p) {
      const { id } = await writeProfile(ctx, p.profile, "contentFilters");
      const categories = [...new Set(p.categories)];
      await ctx.backend.profile.setDemoPlusCategories?.(ctx.net, id, categories);
      const policy = await readPolicy(ctx, id);
      if (!policy || policy.categories.length !== categories.length || !categories.every((x) => policy.categories.includes(x))) {
        throw new CommandError("eero_error", "Could not verify the selected content filters.");
      }
      return { profileId: id, categories: policy.categories };
    },
  }),
  defineCommand({
    id: "plus.domains.apply",
    label: "Import demo profile domains",
    description: "Add up to 50 valid domains to a demo profile one at a time. Return only verified additions and any domains still pending.",
    params: input,
    effect: "write",
    backend: "demo",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    async run(ctx, p) {
      const { id, policy } = await writeProfile(ctx, p.profile, "domainLists");
      const result = preview(p.text, p.list, policy);
      if (result.error) throw new CommandError("bad_params", result.error);
      if (result.rows.some((row) => row.disposition === "invalid" || row.disposition === "conflict")) {
        throw new CommandError("bad_params", "Resolve invalid and conflicting rows in the preview before applying.");
      }
      const pending = result.rows.flatMap((row) => row.disposition === "add" && row.domain ? [row.domain] : []);
      const added: string[] = [];
      for (const domain of pending.slice(0, BATCH_SIZE)) {
        try {
          await ctx.backend.profile.setDemoPlusDomain?.(ctx.net, id, p.list, domain, true);
          const current = await readPolicy(ctx, id);
          if (!current?.[p.list].includes(domain)) throw new CommandError("eero_error", "The domain did not appear in the list.");
          added.push(domain);
        } catch (err) {
          return { added, pending: pending.slice(added.length), notice: toExecuteError(err).message };
        }
      }
      return { added, pending: pending.slice(added.length), notice: pending.length > BATCH_SIZE ? "Review the remaining domains before continuing." : null };
    },
  }),
  defineCommand({
    id: "plus.domains.remove",
    label: "Remove a demo profile domain",
    description: "Remove a domain from a demo profile and verify that it is gone.",
    params: profile.extend({ list, domain: z.string().min(1).max(254) }),
    effect: "write",
    backend: "demo",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["profiles"],
    async run(ctx, p) {
      const { id } = await writeProfile(ctx, p.profile, "domainLists");
      const rows = previewDomainList({ text: p.domain }).rows;
      const domain = rows.length === 1 ? rows[0]?.domain : null;
      if (!domain || /[\r\n]/.test(p.domain)) throw new CommandError("bad_params", "Enter one valid domain.");
      await ctx.backend.profile.setDemoPlusDomain?.(ctx.net, id, p.list, domain, false);
      const current = await readPolicy(ctx, id);
      if (!current || current[p.list].includes(domain)) throw new CommandError("eero_error", "Could not verify the domain removal.");
      return { profileId: id, domain };
    },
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

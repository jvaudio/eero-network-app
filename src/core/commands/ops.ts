import { z } from "zod";
import { CommandError } from "../errors";
import { alertMetrics } from "../ops/alerts";
import { POLL } from "../poll";
import { defineCommand, type AnyCommand, type CommandContext } from "../spec";

const id = z.string().trim().min(1).max(256);
const site = z.object({ siteId: id });
const rule = z.strictObject({
  id,
  siteId: id,
  metric: z.enum(alertMetrics),
  threshold: z.number().nonnegative(),
  recoveryThreshold: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  recoveryDurationMs: z.number().int().nonnegative().optional(),
  maxSampleAgeMs: z.number().int().positive(),
  notifyRecovery: z.boolean().optional(),
  quietHours: z.array(z.strictObject({ startMinuteUtc: z.number().int().min(0).max(1439), endMinuteUtc: z.number().int().min(0).max(1439) })).max(24).optional(),
  maintenance: z.array(z.strictObject({ startAt: z.number().int().nonnegative(), endAt: z.number().int().nonnegative() })).max(24).optional(),
});

function operations(ctx: CommandContext) {
  if (!ctx.operations) throw new CommandError("bad_params", "Site monitoring is unavailable on this host.");
  return ctx.operations;
}

export const commands: AnyCommand[] = [
  defineCommand({
    id: "ops.sites.list", label: "Site health", effect: "query", scope: "account", icon: "activity",
    description: "Lists current and last known health for the sites you can access.",
    params: z.object({}), poll: POLL.network,
    run: ctx => operations(ctx).overview(),
  }),
  defineCommand({
    id: "ops.site.get", label: "Site details", effect: "query", scope: "account", icon: "activity",
    description: "Shows health, rules, and recent alerts for one authorized site ID.",
    params: site, poll: POLL.network,
    run: (ctx, { siteId }) => operations(ctx).detail(siteId),
  }),
  defineCommand({
    id: "ops.site.inventory", label: "Site inventory", effect: "query", scope: "account", icon: "network",
    description: "Reads scoped eero inventory and the explicitly paired UniFi provider for one authorized site ID.",
    params: site.strict(),
    run: (ctx, { siteId }) => operations(ctx).inventory(siteId),
  }),
  defineCommand({
    id: "ops.rule.set", label: "Save alert rule", effect: "write", scope: "account", gate: { area: null },
    description: "Creates or replaces a local alert rule for one site.",
    params: z.object({ rule }),
    run: async (ctx, params) => {
      await operations(ctx).saveRule(params.rule);
      return { saved: true };
    },
  }),
  defineCommand({
    id: "ops.rule.remove", label: "Remove alert rule", effect: "write", scope: "account", gate: { area: null },
    description: "Removes a local site alert rule.",
    params: site.extend({ ruleId: id }),
    run: async (ctx, { siteId, ruleId }) => {
      await operations(ctx).removeRule(siteId, ruleId);
      return { removed: true };
    },
  }),
  defineCommand({
    id: "ops.incident.acknowledge", label: "Acknowledge incident", effect: "write", scope: "account", gate: { area: null },
    description: "Acknowledges an active alert for one site and rule.",
    params: site.extend({ ruleId: id, incidentId: z.string().min(1).max(1_024) }),
    run: async (ctx, { siteId, ruleId, incidentId }) => {
      await operations(ctx).acknowledge(siteId, ruleId, incidentId);
      return { acknowledged: true };
    },
  }),
  defineCommand({
    id: "ops.delivery.set", label: "Change site alert delivery", effect: "write", scope: "account", gate: { area: null }, access: "full",
    description: "Changes where new alerts for one site are sent. Only host-allowlisted destinations can be enabled.",
    params: site.extend({ kind: z.enum(["webhook", "syslog"]), endpoint: z.string().min(1).max(2_048).nullable() }),
    async confirmWhen(_ctx, { endpoint }) {
      return endpoint === null ? null : "Enable forwarding new alerts to this approved destination?";
    },
    run: async (ctx, { siteId, kind, endpoint }) => {
      await operations(ctx).configureDelivery(siteId, kind, endpoint);
      return { enabled: endpoint !== null };
    },
  }),
];

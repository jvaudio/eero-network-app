import { createHash } from "node:crypto";
import { z } from "zod";
import type { Backend } from "../backend";
import { withBoundEeroSession } from "../eero/client";
import { BackendError, CommandError } from "../errors";
import type { Topic } from "../poll";
import { type AnyCommand, type CommandContext, defineCommand, HOST_ONLY, permissionFor, ref } from "../spec";
import { isActiveTimer, type TimerAdapter, TimerError, TimerOverride, type TimerRecord, type TimerScope, type TimerTarget } from "../timers/service";
import { scheduleNow } from "./profile";

const duration = z.number().int().min(1).max(7 * 24 * 60).describe("Duration in minutes, from 1 minute to 7 days.");
const guestTarget = { kind: "guest" } as const;
const targetInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("guest") }),
  z.strictObject({ kind: z.literal("device"), id: ref("device") }),
  z.strictObject({ kind: z.literal("profile"), id: ref("profile") }),
]);
const topics: Topic[] = ["guest", "devices", "profiles", "events"];

/** Keep the account binding local and opaque. Never persist or return a provider token. */
export async function timerOwner(backend: Backend): Promise<string> {
  if (!(await backend.auth.status()).signedIn) throw new BackendError("not_signed_in", "Sign in to manage timers.");
  const { id } = await backend.account.get();
  if (!id) throw new CommandError("access_denied", "The current account could not be verified.");
  const mode = backend.kind === "demo" ? "demo" : backend.fake ? "fake" : "live";
  return createHash("sha256").update(JSON.stringify([mode, id])).digest("hex");
}

export function timerAdapter(ctx: CommandContext, ownerId: string): TimerAdapter {
  async function authorize(scope: TimerScope, target: TimerTarget, write: boolean) {
    if (scope.networkId !== ctx.net || scope.ownerId !== ownerId) {
      throw new CommandError("access_denied", "This timer belongs to a different account or network.");
    }
    // The engine serializes desktop auth changes with background writes. Recheck
    // identity before the state change, including after a provider session refresh.
    if (write && await timerOwner(ctx.backend) !== ownerId) {
      throw new CommandError("access_denied", "This timer belongs to another account.");
    }
    const [network, permissions] = await Promise.all([
      ctx.backend.network.get(scope.networkId),
      ctx.backend.network.permissions(scope.networkId),
    ]);
    const area = target.kind === "guest" ? "settings" : target.kind === "device" ? "devices" : "profiles";
    if (network.id !== scope.networkId || network.connectionMode !== "nat" || permissionFor(permissions, area)?.update !== true) {
      throw new CommandError("access_denied", "This account cannot use this timer on the selected network.");
    }
    return network;
  }

  function independentPause(paused: boolean): never {
    const message = "A profile pause or schedule is controlling this target.";
    if (paused) throw new CommandError("bad_params", message);
    throw new TimerOverride(message);
  }

  return {
    async read(scope, target) {
      const network = await authorize(scope, target, false);
      if (target.kind === "guest") return (await ctx.backend.guest.get(scope.networkId)).enabled;
      if (target.kind === "device") {
        const device = await ctx.backend.device.get(scope.networkId, target.id);
        if (device.id !== target.id || device.blocked) throw new TimerOverride("The device is no longer eligible.");
        // A profile schedule can express a policy independently of a device pause.
        if (device.profileId) {
          const profile = await ctx.backend.profile.get(scope.networkId, device.profileId);
          if (profile.paused || profile.state === "paused" ||
              (profile.schedules.some((s) => s.enabled) && !network.timezone) ||
              scheduleNow(profile.schedules, ctx.now(), network.timezone)) {
            independentPause(device.paused);
          }
        }
        return device.paused;
      }
      const profile = await ctx.backend.profile.get(scope.networkId, target.id);
      if (profile.id !== target.id) throw new TimerOverride("This profile is no longer eligible.");
      if ((profile.schedules.some((s) => s.enabled) && !network.timezone) ||
          scheduleNow(profile.schedules, ctx.now(), network.timezone) ||
          (profile.state === "paused" && !profile.paused)) {
        independentPause(profile.paused);
      }
      return profile.paused;
    },
    async write(scope, target, value) {
      await authorize(scope, target, true);
      // Repeat the policy check immediately before a mutation. The service owns
      // comparison and read-back. The provider does not expose a CAS revision.
      if (await this.read(scope, target) === value) return;
      try {
        if (target.kind === "guest") await ctx.backend.guest.setEnabled(scope.networkId, value);
        else if (target.kind === "device") await ctx.backend.device.setPaused(scope.networkId, target.id, value);
        else await ctx.backend.profile.setPaused(scope.networkId, target.id, value);
      } finally {
        ctx.invalidate(topics);
        if (ctx.selectedNetworkId === scope.networkId) ctx.emit({ type: "timers.changed", networkId: scope.networkId });
      }
    },
  };
}

async function start(ctx: CommandContext, target: TimerTarget, minutes: number) {
  const service = ctx.timers;
  if (!service) throw new CommandError("bad_params", HOST_ONLY);
  return withBoundEeroSession(async () => {
    const ownerId = await timerOwner(ctx.backend);
    try {
      const timer = await service.start({ ownerId, networkId: ctx.net }, target, ctx.now() + minutes * 60_000, timerAdapter(ctx, ownerId));
      if (ctx.selectedNetworkId === ctx.net) ctx.emit({ type: "timers.changed", networkId: ctx.net });
      return visible(timer);
    } catch (error) {
      if (error instanceof TimerOverride || error instanceof TimerError && error.code !== "invalid_store") {
        throw new CommandError("bad_params", error.message);
      }
      if (error instanceof TimerError) throw new CommandError("eero_error", error.message);
      throw error;
    }
  });
}

/** Existing controls keep their result contract and cancel ownership on an explicit local override. */
export async function timerOverride<T>(ctx: CommandContext, target: TimerTarget, change: () => Promise<T>): Promise<T> {
  const service = ctx.timers;
  if (!service || !await service.hasPending().catch(() => false)) return change();
  const ownerId = await timerOwner(ctx.backend).catch(() => null);
  if (!ownerId) return change();
  const result = await service.override({ ownerId, networkId: ctx.net }, target, change);
  if (ctx.selectedNetworkId === ctx.net) ctx.emit({ type: "timers.changed", networkId: ctx.net });
  return result;
}

function visible(timer: TimerRecord) {
  return {
    id: timer.id,
    target: timer.target,
    expiresAt: timer.expiresAt,
    phase: timer.phase,
    verification: timer.verification,
    active: isActiveTimer(timer),
  };
}

export type TimerState = ReturnType<typeof visible>;

export const commands: AnyCommand[] = [
  defineCommand({
    id: "timer.list",
    label: "Local network timers",
    description: "Shows the local timers this desktop is tracking for the selected network.",
    params: z.object({ target: targetInput.optional(), activeOnly: z.boolean().optional() }),
    effect: "query",
    poll: 15,
    async run(ctx, { target, activeOnly }) {
      if (!ctx.timers || activeOnly && !await ctx.timers.hasPending()) return [];
      const ownerId = await timerOwner(ctx.backend);
      const timers = await ctx.timers.list({ ownerId, networkId: ctx.net }, target);
      return (activeOnly ? timers.filter(isActiveTimer) : timers).map(visible);
    },
  }),
  defineCommand({
    id: "device.pause_for",
    label: "Pause device for a duration",
    description: "Pauses the device now and authorizes this desktop to resume it after the duration.",
    params: z.object({ device: ref("device"), minutes: duration }),
    effect: "disruptive",
    gate: { area: "devices", bridgeOff: true },
    invalidates: ["devices", "profiles", "events"],
    confirmMessage: (_ctx, { minutes }) => `The device loses internet for ${minutes} minutes. The desktop resumes it when the timer expires and the network can be reached.`,
    async run(ctx, { device, minutes }) {
      return start(ctx, { kind: "device", id: await ctx.resolve("device", device) }, minutes);
    },
  }),
  defineCommand({
    id: "profile.pause_for",
    label: "Pause profile for a duration",
    description: "Pauses the profile now and authorizes this desktop to resume it after the duration.",
    params: z.object({ profile: ref("profile"), minutes: duration }),
    effect: "disruptive",
    gate: { area: "profiles", bridgeOff: true },
    invalidates: ["devices", "profiles", "events"],
    confirmMessage: (_ctx, { minutes }) => `The profile loses internet for ${minutes} minutes. The desktop resumes it when the timer expires and the network can be reached.`,
    async run(ctx, { profile, minutes }) {
      return start(ctx, { kind: "profile", id: await ctx.resolve("profile", profile) }, minutes);
    },
  }),
  defineCommand({
    id: "guest.shutoff.schedule",
    label: "Schedule guest Wi-Fi shutoff",
    description: "Authorizes this desktop to turn off guest Wi-Fi at the end of the duration.",
    params: z.object({ minutes: duration }),
    effect: "write",
    gate: { area: "settings", bridgeOff: true },
    confirmWhen: async (_ctx, { minutes }) => `Guest Wi-Fi turns off in ${minutes} minutes and disconnects any guests still online.`,
    run: (ctx, { minutes }) => start(ctx, guestTarget, minutes),
  }),
  defineCommand({
    id: "timer.cancel",
    label: "Cancel local timer",
    description: "Cancels the selected timer and keeps the target's current state.",
    params: z.object({ target: targetInput, timer: z.string().uuid() }),
    effect: "write",
    gate: { area: null },
    async run(ctx, { target, timer }) {
      if (!ctx.timers) throw new CommandError("bad_params", HOST_ONLY);
      const ownerId = await timerOwner(ctx.backend);
      const cancelled = await ctx.timers.cancel({ ownerId, networkId: ctx.net }, target, timer);
      if (!cancelled) throw new CommandError("bad_params", "This timer has already ended or changed.");
      if (ctx.selectedNetworkId === ctx.net) ctx.emit({ type: "timers.changed", networkId: ctx.net });
      return { cancelled };
    },
  }),
];

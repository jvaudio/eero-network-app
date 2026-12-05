import { z } from "zod";
import { withBoundEeroSession } from "../eero/client";
import { CommandError } from "../errors";
import { desktopProbeGap } from "../monitoring/desktopGap";
import { MONITORING_INTERVAL_MS } from "../monitoring/source";
import { POLL } from "../poll";
import { defineCommand, type CommandContext } from "../spec";
import { bindDesktopWan, desktopWanBinding, DESKTOP_WAN_BINDING_PREFERENCE, DESKTOP_WAN_BOUND_AT } from "../wan/desktopBinding";
import { WAN_PROBE_VIEWPOINT_PREFERENCE, WAN_QUALITY_FEED } from "../wan/monitoring";

export type WanDesktopStatus = {
  networkId: string;
  canConfigure: boolean;
  configured: boolean;
  state: "off" | "monitoring-paused" | "awaiting-sample" | "sampling" | "binding-unavailable" | "sample-unavailable";
};

function hostAction(ctx: CommandContext) {
  return ctx.surface === "ui" && ctx.backend.kind === "eero" && ctx.backend.fake !== true ? ctx.host.actions?.wanProbe : undefined;
}

export const commands = [
  defineCommand({
    id: "wan.probe.get",
    label: "Desktop WAN probe status",
    description: "Shows whether this site's desktop probes are configured and whether verified measurements are available.",
    params: z.object({}),
    effect: "query",
    scope: "network",
    poll: POLL.network,
    async run(ctx): Promise<WanDesktopStatus> {
      const { preferences, observations } = await ctx.monitoring.read(ctx.net);
      const binding = desktopWanBinding(preferences);
      const now = ctx.now();
      const latest = binding && observations.findLast((row) => row.source.kind === "host" &&
        row.source.viewpoint === binding.viewpoint && row.data.networkId === ctx.net && row.collectedAt <= now &&
        (row.kind === WAN_QUALITY_FEED || (row.kind === "gap" && row.data.feed === WAN_QUALITY_FEED)));
      let state: WanDesktopStatus["state"] = "off";
      if (binding) {
        state = preferences.enabled !== true ? "monitoring-paused" : !latest || latest.data.bindingStart === true ? "awaiting-sample"
          : latest.data.lostBinding === true ? "binding-unavailable"
          : latest.kind === "gap" || now - latest.observedAt >= MONITORING_INTERVAL_MS * 1.5 ? "sample-unavailable" : "sampling";
      }
      return { networkId: ctx.net, canConfigure: !!hostAction(ctx), configured: !!binding, state };
    },
  }),
  defineCommand({
    id: "wan.probe.set",
    label: "Configure desktop WAN probes",
    description: "In the desktop window, verify and bind probes to this eero NAT network, or turn its probes off.",
    params: z.object({ enabled: z.boolean() }),
    effect: "write",
    access: "full",
    scope: "network",
    gate: { area: null },
    async run(ctx, { enabled }): Promise<{ enabled: boolean }> {
      const host = hostAction(ctx);
      if (!host) throw new CommandError("access_denied", "Desktop WAN probe binding is available only in a supported desktop window.");
      const networkId = ctx.net;
      let binding: ReturnType<typeof bindDesktopWan> = null;
      if (enabled) {
        const proof = await host.readLan(AbortSignal.timeout(3_000)).catch(() => null);
        if (!proof) throw new CommandError("bad_params", "This desktop could not verify a unique local IPv4 gateway and its hardware address.");
        binding = await withBoundEeroSession(async () => {
          const [network, routing, devices, permissions] = await Promise.all([
            ctx.backend.network.get(networkId), ctx.backend.routing.get(networkId), ctx.backend.eero.list(networkId),
            ctx.backend.network.permissions(networkId),
          ]);
          if (permissions.role !== "owner" && permissions.role !== "admin") {
            throw new CommandError("access_denied", "Binding desktop probes requires site administrator access.");
          }
          const verified = bindDesktopWan(networkId, network, routing, devices, proof);
          const current = await host.readLan(AbortSignal.timeout(3_000)).catch(() => null);
          const repeated = current && bindDesktopWan(networkId, network, routing, devices, current);
          if (!verified || verified.lanFingerprint !== repeated?.lanFingerprint) {
            throw new CommandError("bad_params", "The local IPv4 gateway, hardware address and subnet could not be matched to this eero NAT network.");
          }
          return verified;
        });
      }
      let changed = false;
      await ctx.monitoring.update(networkId, ({ preferences, observations }) => {
        const previous = desktopWanBinding(preferences);
        const selected = preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
        if (binding && previous?.lanFingerprint === binding.lanFingerprint) return;
        if (!binding && preferences[DESKTOP_WAN_BINDING_PREFERENCE] === undefined) return;
        const at = ctx.now();
        if (binding) {
          preferences[DESKTOP_WAN_BINDING_PREFERENCE] = binding;
          preferences[DESKTOP_WAN_BOUND_AT] = at;
          preferences[WAN_PROBE_VIEWPOINT_PREFERENCE] = binding.viewpoint;
        } else {
          delete preferences[DESKTOP_WAN_BINDING_PREFERENCE];
          // Leave the non-identifying viewpoint selected for access to retained evidence.
        }
        preferences.wanProbeRevision = (typeof preferences.wanProbeRevision === "number" ? preferences.wanProbeRevision : 0) + 1;
        if (previous) observations.push(desktopProbeGap(networkId, previous.viewpoint, at, binding ? "Desktop probe rebound" : "Desktop probes turned off", "end"));
        if (binding && typeof selected === "string") {
          if (!previous) observations.push(desktopProbeGap(networkId, selected, at, "Desktop probe rebound", "end"));
          observations.push(desktopProbeGap(networkId, binding.viewpoint, at, "Awaiting verified desktop sample", "start"));
        }
        changed = true;
      });
      if (changed) host.changed(networkId);
      return { enabled };
    },
  }),
];

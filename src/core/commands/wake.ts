import { z } from "zod";
import { CommandError } from "../errors";
import { type AnyCommand, type CommandContext, defineCommand, HOST_ONLY, permissionFor, ref } from "../spec";
import { resolveWakeDeviceRoute, wakeDevice } from "../wake";

async function wakeInput(ctx: CommandContext, deviceId: string) {
  const transport = ctx.surface === "ui" ? ctx.host.actions?.wake : undefined;
  if (!transport) throw new CommandError("bad_params", HOST_ONLY);
  if (ctx.selectedNetworkId !== ctx.net) throw new CommandError("bad_params", "Select that network before sending a wake request.");
  const [network, permissions, devices, eeros] = await Promise.all([
    ctx.backend.network.get(ctx.net),
    ctx.backend.network.permissions(ctx.net),
    ctx.backend.device.list(ctx.net),
    ctx.backend.eero.list(ctx.net),
  ]);
  if (network.id !== ctx.net || network.status === "offline" || network.connectionMode !== "nat" ||
      permissionFor(permissions, "devices")?.update !== true || ctx.selectedNetworkId !== ctx.net) {
    throw new CommandError("access_denied", "Wake is unavailable on this network.");
  }
  const gateways = eeros.filter((eero) => eero.isGateway);
  const gateway = gateways.length === 1 ? gateways[0] : undefined;
  const lan = { subnet: gateway?.subnet ?? null, gatewayIp: gateway?.gatewayIp ?? null };
  return {
    devices,
    deviceId,
    lan,
    transport: {
      resolveRoute: transport.resolveRoute,
      async send(route: Parameters<typeof transport.send>[0], mac: string) {
        if (ctx.selectedNetworkId !== ctx.net) throw new CommandError("access_denied", "The selected network changed.");
        return transport.send(route, mac);
      },
    },
  };
}

// Wake accepts an inventory ID only. It never accepts a caller's address or port.
const deviceParam = z.strictObject({ device: ref("device").describe("The device ID from the selected network's inventory.") });

export const commands: AnyCommand[] = [
  defineCommand({
    id: "device.wake.status",
    label: "Check Wake-on-LAN availability",
    params: deviceParam,
    effect: "query",
    async run(ctx, { device }) {
      try {
        return await resolveWakeDeviceRoute(await wakeInput(ctx, device));
      } catch (err) {
        if (err instanceof CommandError) return { eligible: false, reason: err.message } as const;
        throw err;
      }
    },
  }),
  defineCommand({
    id: "device.wake",
    label: "Send Wake-on-LAN request",
    description: "Sends a local wake request to an eligible wired device after confirmation. Device status comes from a separate inventory read.",
    params: deviceParam,
    effect: "write",
    gate: { area: "devices", bridgeOff: true },
    async confirmWhen(ctx, { device }) {
      const eligibility = await resolveWakeDeviceRoute(await wakeInput(ctx, device));
      if (!eligibility.eligible) throw new CommandError("bad_params", eligibility.reason);
      return "Send a Wake-on-LAN request to this device on the selected local network?";
    },
    async run(ctx, { device }) {
      return wakeDevice({ ...await wakeInput(ctx, device), siteId: ctx.net, confirmed: true });
    },
  }),
];

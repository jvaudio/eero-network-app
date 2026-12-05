import { z } from "zod";
import { withBoundEeroSession } from "../eero/client";
import { CommandError } from "../errors";
import { RESTORE_BATCH_LIMIT } from "../model";
import { applyRestore, exportSnapshot, observeRecoverySnapshot, previewRestore, recoverySnapshotSchema, restoreApplyInputSchema, type RecoveryAdapter, type RecoveryKind, type RecoveryState } from "../recovery";
import { type AnyCommand, type CommandContext, defineCommand, HOST_ONLY, permissionFor } from "../spec";
import { timerOwner } from "./timer";


async function adapter(ctx: CommandContext, includeHistory = false): Promise<RecoveryAdapter> {
  const { backend, net } = ctx;
  const ownerId = await timerOwner(backend);
  const testBackend = backend.kind === "demo" || backend.fake;
  return {
    async read(): Promise<RecoveryState> {
      if (await timerOwner(backend) !== ownerId) throw new CommandError("access_denied", "The restore account changed.");
      const [network, permissions, devices, capabilities] = await Promise.all([
        backend.network.get(net),
        backend.network.permissions(net),
        backend.device.list(net),
        backend.network.capabilities(net),
      ]);
      if (network.id !== net || capabilities.networkId !== net) throw new CommandError("access_denied", "The restore network changed.");
      const nat = network.connectionMode === "nat";
      const canApply = nat && network.status !== "offline" && !!permissions.role && !!testBackend;
      // Live restore is gated until the shared capability resolver can attest to
      // each operation. Existing export/read behavior remains available.
      const routingAllowed = canApply && permissionFor(permissions, "settings")?.update === true;
      const profileAllowed = canApply && permissionFor(permissions, "profiles")?.create === true;
      const [routing, profiles, history] = await Promise.all([
        nat ? backend.routing.get(net) : { reservations: [], forwards: [], lan: null },
        nat ? backend.profile.list(net) : [],
        includeHistory ? backend.events.list(net, null) : null,
      ]);
      const lists = capabilities.features.domainLists;
      const readPolicy = backend.profile.demoPlusPolicy;
      const domainPolicies = backend.kind === "demo" && lists.read.state === "available" && readPolicy
        ? new Map(await Promise.all(profiles.map(async (profile) => [profile.id, await readPolicy(net, profile.id)] as const)))
        : undefined;
      const completeReads: RecoveryKind[] = [];
      // The eero model mappers can omit raw rows or replace missing fields with
      // defaults. The demo exposes its complete collections directly.
      if (backend.kind === "demo" && nat) {
        if (permissionFor(permissions, "settings")?.read === true) completeReads.push("reservation", "forward");
        if (permissionFor(permissions, "profiles")?.read === true) {
          completeReads.push("profile", "schedule");
          if (domainPolicies) completeReads.push("domain_entry");
        }
      }
      return {
        target: JSON.stringify([ownerId, net]),
        devices,
        routing,
        profiles,
        domainPolicies,
        completeReads,
        history: history?.events.map(({ at }) => ({ at })),
        capabilities: {
          reservation: routingAllowed && routing.lan !== null ? "supported" : "unknown",
          forward: routingAllowed && routing.lan !== null ? "supported" : "unknown",
          forwardRange: routingAllowed && network.capabilities.port_forward_range === true ? "supported" : "unknown",
          profile: profileAllowed ? "supported" : "unknown",
          schedule: profileAllowed && !!network.timezone ? "supported" : "unknown",
          domain_entry: domainPolicies && lists.write.state === "available" && backend.profile.setDemoPlusDomain
            ? "supported" : "unknown",
        },
      };
    },
    async add(op) {
      if (!testBackend || await timerOwner(backend) !== ownerId) {
        throw new CommandError("access_denied", "Restore writes require verified account and provider capability.");
      }
      switch (op.kind) {
        case "reservation": return backend.routing.addReservation(net, op.input);
        case "forward": return backend.routing.addForward(net, op.input);
        case "profile": return backend.profile.create(net, op.input);
        case "schedule": return backend.profile.addSchedule(net, op.profileId, op.input);
        case "domain_entry": {
          const write = backend.profile.setDemoPlusDomain;
          const status = await backend.network.capabilities(net);
          if (backend.kind !== "demo" || !write || status.networkId !== net || status.features.domainLists.write.state !== "available") {
            throw new CommandError("access_denied", "The destination domain list is unavailable for changes.");
          }
          return write(net, op.profileId, op.list, op.domain, true);
        }
      }
    },
  };
}

export const commands: AnyCommand[] = [
  defineCommand({
    id: "recovery.snapshot.export",
    label: "Export recovery snapshot",
    description: "Exports configuration without passwords. Optional history contains only timestamps from the newest activity page.",
    icon: "download",
    params: z.object({ includeHistory: z.boolean().optional() }),
    effect: "query",
    run: (ctx, { includeHistory }) => withBoundEeroSession(async () => {
      const provider = await adapter(ctx, includeHistory);
      return exportSnapshot(await provider.read());
    }),
  }),
  defineCommand({
    id: "recovery.snapshot.observe",
    label: "Observe recovery configuration",
    description: "Reads password-free configuration for the scoped network and identifies fully observed groups.",
    params: z.object({}),
    effect: "query",
    run: (ctx) => withBoundEeroSession(async () => observeRecoverySnapshot(await (await adapter(ctx)).read())),
  }),
  defineCommand({
    id: "recovery.restore.preview",
    label: "Preview selective restore",
    description: "Compares a password-free snapshot against the selected network and identifies unsupported or conflicting settings.",
    params: z.object({ snapshot: recoverySnapshotSchema }),
    effect: "query",
    run: (ctx, { snapshot }) => withBoundEeroSession(async () => previewRestore(snapshot, await adapter(ctx))),
  }),
  defineCommand({
    id: "recovery.restore.apply",
    label: "Apply selected settings",
    description: "Adds only the selected, confirmed settings and reads each one back. Enabled schedules and port forwarding rules can affect connectivity.",
    params: z.object({
      snapshot: recoverySnapshotSchema,
      selected: restoreApplyInputSchema.shape.selected.max(RESTORE_BATCH_LIMIT),
      previewToken: restoreApplyInputSchema.shape.previewToken,
    }),
    effect: "write",
    access: "full",
    gate: { area: null, bridgeOff: true },
    confirmWhen: async () => "Add the selected settings to this network? Port forwards can expose services and active schedules can pause devices.",
    invalidates: ["routing", "profiles", "devices", "events"],
    async run(ctx, { snapshot, selected, previewToken }) {
      if (ctx.surface !== "ui") throw new CommandError("bad_params", HOST_ONLY);
      return withBoundEeroSession(async () => applyRestore(snapshot, { selected, previewToken, confirm: true }, await adapter(ctx)));
    },
  }),
];

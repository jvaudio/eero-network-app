import { createHash } from "node:crypto";

import type { Backend } from "../backend";
import { BackendError, CommandError } from "../errors";
import type { ConnectionMode, Iso, Permissions, Status } from "../model";
import { permissionFor } from "../spec";
import type { UniFiFeed, UniFiSiteRead } from "./unifi";

type EeroScope = { provider: "eero"; accountScope: string; networkId: string };
type UniFiScope = { provider: "unifi"; connectionId: string; siteId: string };

type UnavailableReason =
  | Extract<UniFiFeed<never>, { state: "unavailable" }>["reason"]
  | "provider_unavailable";

type Feed<Scope, Value> = { scope: Scope; requestedAt: Iso } & (
  | { state: "available"; readCompletedAt: Iso; value: Value }
  | { state: "unavailable"; reason: UnavailableReason }
);

type NetworkState = { name: string; status: Status; mode: ConnectionMode | null };
type EeroNode = {
  id: string;
  location: string;
  model: string | null;
  role: "gateway" | "mesh_gateway" | "mesh_node";
  status: Status;
  firmware: string | null;
};
type Client = { id: string; name: string; connected: boolean };
type ConnectedUniFiClient = { id: string; name: string; type: string; connected: true; connectedAt: Iso | null };
type UniFiNode = {
  id: string;
  name: string;
  model: string;
  status: Status;
  firmware: string | null;
  features: string[] | null;
  interfaces: string[] | null;
};

export type MixedProviderSnapshot = {
  eero: {
    network: Feed<EeroScope, NetworkState>;
    nodes: Feed<EeroScope, EeroNode[]>;
    clients: Feed<EeroScope, Client[]>;
  };
  unifi:
    | { state: "not_read"; reason: "mode_unknown" | "not_bridged" | "not_paired" | "binding_unavailable" }
    | { state: "read"; devices: Feed<UniFiScope, UniFiNode[]>; clients: Feed<UniFiScope, ConnectedUniFiClient[]> };
  upstream:
    | { state: "unknown" }
    | { state: "operator_configured"; scope: UniFiScope; deviceId: string };
};

export type UniFiBinding = {
  connectionId: string;
  siteId: string;
  upstreamDeviceId?: string;
  readSite(siteId: string, signal?: AbortSignal): Promise<UniFiSiteRead>;
};

type MixedProviderOptions = {
  backend: Pick<Backend, "account" | "network" | "eero" | "device">;
  /** Host-owned binding lookup. The eero account ID and UniFi credential stay in the host. */
  findBinding(accountId: string, networkId: string): Promise<UniFiBinding | null>;
  now?: () => number;
};

function eeroUnavailable(err: unknown): UnavailableReason {
  if (err instanceof BackendError) {
    if (err.code === "rate_limited") return "rate_limited";
    if (err.code === "network_error") return "unreachable";
    if (err.code === "not_signed_in" || err.detail?.status === 401 || err.detail?.status === 403) {
      return "access_denied";
    }
  }
  return "provider_unavailable";
}

function hashIdentity(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function unifiStatus(value: string): Status {
  switch (value) {
    case "ONLINE": return "online";
    case "OFFLINE": return "offline";
    case "UPDATING": return "updating";
    case "CONNECTION_INTERRUPTED":
    case "ISOLATED": return "degraded";
    default: return "unknown";
  }
}

/** Read a single eero deployment and its explicitly bound UniFi site. */
export function createMixedProviderReader({ backend, findBinding, now = Date.now }: MixedProviderOptions) {
  const stamp = () => new Date(now()).toISOString();

  async function observe<T>(
    scope: EeroScope,
    permissions: Permissions,
    area: "network" | "eeros" | "devices",
    read: () => Promise<T>,
  ): Promise<Feed<EeroScope, T>> {
    const requestedAt = stamp();
    if (permissionFor(permissions, area)?.read !== true) {
      return { scope, requestedAt, state: "unavailable", reason: "access_denied" };
    }
    try {
      const value = await read();
      return { scope, requestedAt, state: "available", readCompletedAt: stamp(), value };
    } catch (err) {
      return { scope, requestedAt, state: "unavailable", reason: eeroUnavailable(err) };
    }
  }

  return async function readMixedProviderSite(networkId: string, signal?: AbortSignal): Promise<MixedProviderSnapshot> {
    signal?.throwIfAborted();
    const membership = await backend.network.list();
    signal?.throwIfAborted();
    if (!membership.some((entry) => entry.id === networkId)) {
      throw new CommandError("access_denied", "This eero network is outside the account's membership.");
    }
    const [account, permissions] = await Promise.all([
      backend.account.get(),
      backend.network.permissions(networkId),
    ]);
    signal?.throwIfAborted();
    if (!account.id || permissionFor(permissions, "network")?.read !== true) {
      throw new CommandError("access_denied", "This eero network is unavailable to the signed-in account.");
    }

    const scope: EeroScope = { provider: "eero", accountScope: hashIdentity(account.id), networkId };
    const [network, nodes, clients] = await Promise.all([
      observe(scope, permissions, "network", async () => {
        const network = await backend.network.get(networkId);
        return { name: network.name, status: network.status, mode: network.connectionMode };
      }),
      observe(scope, permissions, "eeros", () => backend.eero.list(networkId)),
      observe(scope, permissions, "devices", async () => {
        return (await backend.device.list(networkId)).map((client) => ({
          id: hashIdentity(account.id, networkId, client.id),
          name: client.nickname ?? client.name,
          connected: client.connected,
        }));
      }),
    ]);
    signal?.throwIfAborted();

    const mode = network.state === "available" ? network.value.mode : null;
    const nodeFeed: Feed<EeroScope, EeroNode[]> = nodes.state === "available" ? {
      ...nodes,
      value: nodes.value.map((node) => ({
        id: node.id,
        location: node.location,
        model: node.model,
        role: node.isGateway ? (mode === "bridged" ? "mesh_gateway" : "gateway") : "mesh_node",
        status: node.status,
        firmware: node.firmware,
      })),
    } : nodes;
    const eero = { network, nodes: nodeFeed, clients };
    const unknown: MixedProviderSnapshot["upstream"] = { state: "unknown" };

    if (mode !== "bridged") {
      return { eero, unifi: { state: "not_read", reason: mode === null ? "mode_unknown" : "not_bridged" }, upstream: unknown };
    }
    const binding = await findBinding(account.id, networkId).catch(() => undefined);
    signal?.throwIfAborted();
    if (!binding) {
      return { eero, unifi: { state: "not_read", reason: binding === null ? "not_paired" : "binding_unavailable" }, upstream: unknown };
    }

    const unifiScope: UniFiScope = { provider: "unifi", connectionId: binding.connectionId, siteId: binding.siteId };
    const requestedAt = stamp();
    const remote = await binding.readSite(binding.siteId, signal).catch(() => null);
    signal?.throwIfAborted();
    // The two UniFi feeds share one read window. A device's observation time
    // can be earlier than this read, including when the controller caches data.
    const readCompletedAt = stamp();
    function unifiFeed<Input, Output>(
      feed: UniFiFeed<Input> | undefined,
      project: (value: Input) => Output,
    ): Feed<UniFiScope, Output> {
      if (!feed || feed.state === "unavailable") {
        return { scope: unifiScope, requestedAt, state: "unavailable", reason: feed?.reason ?? "provider_unavailable" };
      }
      return { scope: unifiScope, requestedAt, readCompletedAt, state: "available", value: project(feed.value) };
    }

    const devices = unifiFeed(remote?.devices, (rows) => rows.map((node) => ({
      id: node.id,
      name: node.name,
      model: node.model,
      status: unifiStatus(node.state),
      firmware: node.firmwareVersion ?? null,
      features: node.features,
      interfaces: node.interfaces,
    })));
    const unifiClients = unifiFeed(remote?.clients, (rows) => rows.map((client) => ({
      id: client.id,
      name: client.name,
      type: client.type,
      connectedAt: client.connectedAt,
      connected: true as const,
    })));
    const upstream = binding.upstreamDeviceId?.toLowerCase();
    return {
      eero,
      unifi: { state: "read", devices, clients: unifiClients },
      upstream: upstream && devices.state === "available" && devices.value.some((device) => device.id === upstream)
        ? { state: "operator_configured", scope: unifiScope, deviceId: upstream }
        : unknown,
    };
  };
}

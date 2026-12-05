import type { Device, Eero, Network, Profile, UsageBreakdown } from "./model";

export type TopologyFeed = "network" | "eeros" | "devices" | "profiles" | "usage";
export type TopologyFreshness = {
  state: "loading" | "current" | "stale" | "unavailable";
  fetchedAt: number | null;
  error: string | null;
};

type LinkKind = "wired" | "wireless" | "unknown";
type TopologyLink = {
  kind: LinkKind;
  provenance: "reported" | "inferred" | "unresolved" | "none";
  reason: string | null;
};

type NodeBase = {
  id: string;
  entityId: string;
  label: string;
  parentId: string | null;
  children: readonly string[];
  link: TopologyLink;
};

export type TopologyNode = NodeBase & (
  | { kind: "network"; network: Network | undefined }
  | { kind: "group"; entityId: "unresolved" | "offline" }
  | { kind: "eero"; eero: Eero; role: "Gateway" | "Mesh gateway" | "Satellite" | "Echo extender" }
  | {
      kind: "device";
      device: Device;
      attachedEeroId: string | null;
      historicalEeroId: string | null;
      profileName: string | null;
      /** Bytes over the last 24 hours. Null means no per-device measurement was reported. */
      usage: { down: number; up: number } | null;
    }
);

export type NetworkTopologySnapshot = {
  networkId: string;
  rootId: string;
  nodes: ReadonlyMap<string, TopologyNode>;
  freshness: Readonly<Partial<Record<TopologyFeed, TopologyFreshness>>>;
};

type TopologyInput = {
  networkId: string;
  networkName?: string;
  network?: Network;
  eeros?: readonly Eero[];
  devices?: readonly Device[];
  profiles?: readonly Profile[];
  usage?: UsageBreakdown;
  freshness?: NetworkTopologySnapshot["freshness"];
};

export function topologyNodeId(networkId: string, kind: TopologyNode["kind"], entityId: string): string {
  return [encodeURIComponent(networkId), kind, encodeURIComponent(entityId)].join("/");
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const compare = (a: string, b: string): number => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
const noLink: TopologyLink = { kind: "unknown", provenance: "none", reason: null };
const reported = (kind: LinkKind): TopologyLink => ({ kind, provenance: "reported", reason: null });
const unresolved = (kind: LinkKind, reason: string): TopologyLink => ({ kind, provenance: "unresolved", reason });

/** Only treat an identifier as a MAC when it matches the full address. */
function macKey(id: string | null): string | null {
  const compact = id?.replace(/[:-]/g, "").toLowerCase();
  return compact && /^[0-9a-f]{12}$/.test(compact) ? compact : null;
}

function keyed<T>(values: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const id = key(value);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(value);
    else groups.set(id, [value]);
  }
  return groups;
}

/** Reported mesh cycles have no defensible direction. Mark each member explicitly. */
function cycleMembers(parents: ReadonlyMap<string, string>): Set<string> {
  const done = new Set<string>();
  const cycles = new Set<string>();
  for (const start of parents.keys()) {
    const path = new Map<string, number>();
    let node: string | undefined = start;
    while (node !== undefined && !done.has(node) && !path.has(node)) {
      path.set(node, path.size);
      node = parents.get(node);
    }
    const cycleStart = node === undefined ? undefined : path.get(node);
    for (const [id, index] of path) {
      done.add(id);
      if (cycleStart !== undefined && index >= cycleStart) cycles.add(id);
    }
  }
  return cycles;
}

function attachment(device: Device, resolve: (id: string | null) => string | null) {
  const eeroId = resolve(device.eeroId) ?? device.eeroId;
  const portEeroId = resolve(device.wiredPort?.eeroId ?? null) ?? device.wiredPort?.eeroId ?? null;
  const bandIsWireless = device.band !== null && device.band !== "wired";
  const conflict = Boolean(portEeroId && ((eeroId && eeroId !== portEeroId) || bandIsWireless));
  const kind: LinkKind = device.wiredPort && bandIsWireless ? "unknown"
    : device.wiredPort || device.band === "wired" ? "wired" : bandIsWireless ? "wireless" : "unknown";
  return { parent: eeroId ?? portEeroId, kind, conflict };
}

const conflictReason = "Conflicting attachment reports";

export function buildNetworkTopology({
  networkId, networkName, network, eeros = [], devices = [], profiles = [], usage, freshness = {},
}: TopologyInput): NetworkTopologySnapshot {
  const nodes = new Map<string, TopologyNode>();
  const children = new Map<string, string[]>();
  const id = (kind: TopologyNode["kind"], entityId: string) => topologyNodeId(networkId, kind, entityId);
  const rootId = id("network", networkId);
  const add = (node: TopologyNode) => {
    nodes.set(node.id, node);
    if (!node.parentId) return;
    const siblings = children.get(node.parentId);
    if (siblings) siblings.push(node.id);
    else children.set(node.parentId, [node.id]);
  };

  add({ id: rootId, entityId: networkId, label: network?.nickname || network?.name || networkName || "Network", kind: "network", network, parentId: null, children: [], link: noLink });
  const group = (entityId: "unresolved" | "offline") => {
    const groupId = id("group", entityId);
    if (!nodes.has(groupId)) {
      const label = entityId === "unresolved" ? "Unresolved links" : "Offline and unassigned";
      add({ id: groupId, entityId, label, kind: "group", parentId: rootId, children: [], link: noLink });
    }
    return groupId;
  };

  // Prefer physical eeros, gateways and explicit inventory identifiers. A
  // Built-in duplicate with a matching MAC can still be used as a parent alias.
  const orderedEeros = [...eeros].sort((a, b) =>
    Number(b.isGateway) - Number(a.isGateway) || Number(a.kind === "builtin") - Number(b.kind === "builtin") ||
    compare(a.id, b.id) || compare(a.upstream ?? "", b.upstream ?? "") || compare(a.location, b.location) ||
    compare(a.backhaul ?? "", b.backhaul ?? ""),
  );
  const variantsByEero = new Map<string, Eero[]>();
  const aliases = new Map<string, string>();
  const byMac = new Map<string, string>();
  for (const eero of orderedEeros) {
    if (!eero.id) continue;
    const mac = macKey(eero.mac) ?? macKey(eero.id);
    const canonical = aliases.get(eero.id) ?? (mac ? byMac.get(mac) : undefined) ?? eero.id;
    aliases.set(eero.id, canonical);
    if (mac && !byMac.has(mac)) byMac.set(mac, canonical);
    const variants = variantsByEero.get(canonical);
    if (variants) variants.push(eero);
    else variantsByEero.set(canonical, [eero]);
  }
  const resolve = (ref: string | null) => {
    if (!ref) return null;
    return aliases.get(ref) ?? byMac.get(macKey(ref) ?? "") ?? null;
  };
  const soleGateways = [...variantsByEero.values()].filter(([eero]) => eero?.isGateway);
  const candidateParents = new Map<string, string>();
  const eeroLinks = new Map<string, TopologyLink>();
  for (const [entityId, [eero, ...duplicates]] of variantsByEero) {
    if (!eero) continue;
    const backhaul = eero.backhaul ?? "unknown";
    const upstream = resolve(eero.upstream);
    let reason: string | null = null;
    if (eero.isGateway) {
      if (soleGateways.length > 1) reason = "Multiple gateways reported";
      else if (eero.upstream || duplicates.some((other) => !other.isGateway || other.upstream)) reason = "Gateway upstream is contradictory";
      else eeroLinks.set(entityId, noLink);
    } else if (duplicates.some((other) =>
      (resolve(other.upstream) ?? other.upstream) !== (upstream ?? eero.upstream) ||
      (other.backhaul !== null && eero.backhaul !== null && other.backhaul !== eero.backhaul),
    )) reason = "Conflicting upstream reports";
    else if (upstream === entityId) reason = "Upstream points to itself";
    else if (!upstream) reason = eero.upstream ? "Reported upstream is absent" : "Upstream unknown";
    else {
      candidateParents.set(entityId, upstream);
      eeroLinks.set(entityId, reported(backhaul));
    }
    if (reason) eeroLinks.set(entityId, unresolved(backhaul, reason));
  }

  const cycles = cycleMembers(candidateParents);
  for (const [entityId, [eero]] of variantsByEero) {
    if (!eero) continue;
    const link = cycles.has(entityId)
      ? unresolved(eero.backhaul ?? "unknown", "Upstream cycle") : eeroLinks.get(entityId) ?? noLink;
    const parent = candidateParents.get(entityId);
    const parentId = link.provenance === "unresolved" ? group("unresolved") : parent ? id("eero", parent) : rootId;
    const role = eero.isGateway ? (network?.connectionMode === "bridged" ? "Mesh gateway" : "Gateway")
      : eero.kind === "builtin" ? "Echo extender" : "Satellite";
    add({ id: id("eero", entityId), entityId, label: eero.location || eero.model || role, kind: "eero", parentId, children: [], link, eero, role });
  }

  const profileNames = new Map(profiles.map((profile) => [profile.id, profile.name]));
  const measurements = new Map<string, { down: number; up: number }>();
  if (usage?.range === "day" && usage.by === "device") {
    for (const row of usage.rows) {
      if (row.id === null) continue;
      const { down, up } = row;
      const key = macKey(row.id) ?? row.id;
      // The command orders rows by volume. A repeated identifier is one report.
      if (!measurements.has(key)) measurements.set(key, { down, up });
    }
  }

  for (const variants of keyed(devices, (device) => macKey(device.id) ?? device.id).values()) {
    const reports = [...variants].sort((a, b) =>
      Number(b.connected) - Number(a.connected) || compare(b.lastActive ?? "", a.lastActive ?? "") ||
      compare(a.id, b.id) || compare(a.eeroId ?? "", b.eeroId ?? "") || compare(a.name, b.name),
    );
    const device = reports[0];
    if (!device) continue;
    const mac = macKey(device.mac) ?? macKey(device.id);
    // A provider-listed extender (or eero) can also appear in client inventory.
    if ((mac && byMac.has(mac)) || variantsByEero.get(aliases.get(device.id) ?? "")?.[0]?.kind === "builtin") continue;
    const observation = attachment(device, resolve);
    const attached = resolve(observation.parent);
    const alternatives = reports.slice(1).filter((other) => other.connected).map((other) => attachment(other, resolve));
    const conflictingKind = alternatives.some((other) => other.kind !== observation.kind);
    const conflict = observation.conflict || conflictingKind ||
      alternatives.some((other) => other.conflict || other.parent !== observation.parent);
    const kind = conflictingKind ? "unknown" : observation.kind;
    const attachedEeroId = device.connected && !conflict ? attached : null;
    const historicalEeroId = device.connected ? null : (attached ?? observation.parent);
    const link = !device.connected ? noLink : attachedEeroId ? reported(kind)
      : unresolved(kind, conflict ? conflictReason : observation.parent ? "Reported eero is absent" : "Connected eero unknown");
    const parentId = !device.connected ? group("offline") : attachedEeroId ? id("eero", attachedEeroId) : group("unresolved");
    add({
      id: id("device", device.id), entityId: device.id, label: device.name || device.hostname || "Unknown device", kind: "device",
      parentId, children: [], link, device, attachedEeroId, historicalEeroId,
      profileName: device.profileId ? profileNames.get(device.profileId) ?? null : null,
      usage: measurements.get(mac ?? device.id) ?? null,
    });
  }

  const rank = (node: TopologyNode) => node.kind === "eero" ? 0 : node.kind === "device" ? 1 : node.entityId === "unresolved" ? 2 : 3;
  for (const [parentId, childIds] of children) {
    const parent = nodes.get(parentId);
    if (!parent) continue;
    childIds.sort((a, b) => {
      const left = nodes.get(a)!;
      const right = nodes.get(b)!;
      return rank(left) - rank(right) || compare(left.label, right.label) || compare(left.id, right.id);
    });
    nodes.set(parentId, { ...parent, children: childIds });
  }

  return { networkId, rootId, nodes, freshness };
}

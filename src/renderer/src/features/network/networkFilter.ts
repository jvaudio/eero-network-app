import type { Band } from "../../../../core/model";
import { type NetworkTopologySnapshot, topologyNodeId } from "../../../../core/networkTopology";
import { lastKnownWired } from "./networkLinkHealth";

export type ClientFilter = "all" | "connected" | "offline" | "guest" | Band;

export function filterTopology(snapshot: NetworkTopologySnapshot, search: string, clientFilter: ClientFilter): ReadonlySet<string> | null {
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length && clientFilter === "all") return null;
  const included = new Set<string>();
  for (const node of snapshot.nodes.values()) {
    const fields: (string | null)[] = [node.label];
    if (node.kind === "device") {
      const { device } = node;
      const matchesFilter = clientFilter === "all" ||
        (clientFilter === "connected" && device.connected) ||
        (clientFilter === "offline" && !device.connected) ||
        (clientFilter === "guest" && device.ssid === "guest") ||
        (clientFilter === "wired" && (node.link.kind === "wired" || lastKnownWired(node))) ||
        (clientFilter !== "wired" && device.connected && clientFilter === device.band);
      if (!matchesFilter) continue;
      const eeroId = node.attachedEeroId ?? node.historicalEeroId;
      const parent = eeroId ? snapshot.nodes.get(topologyNodeId(snapshot.networkId, "eero", eeroId)) : undefined;
      fields.push(parent?.label ?? null, node.profileName, device.hostname, device.model, device.mac,
        device.mac.replace(/[:-]/g, ""), node.entityId, device.ipv4, ...device.ipv6, device.ipv6LinkLocal);
    } else if (node.kind === "eero" && clientFilter === "all") {
      fields.push(node.eero.model, node.eero.location, node.eero.serial, node.eero.mac, node.entityId);
    } else {
      continue;
    }
    const haystack = fields.filter(Boolean).join(" ").toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    let id: string | null = node.id;
    while (id && !included.has(id)) {
      included.add(id);
      id = snapshot.nodes.get(id)?.parentId ?? null;
    }
  }
  return included;
}

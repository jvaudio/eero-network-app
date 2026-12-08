import { topologyNodeId, type NetworkTopologySnapshot, type TopologyNode } from "../../../../core/networkTopology";
import type { AssociationTimelineEntry } from "../../../../core/rf/roaming";

type Client = Extract<TopologyNode, { kind: "device" }>;

export function historicalClientPath(snapshot: NetworkTopologySnapshot, client: Client, entry: AssociationTimelineEntry) {
  // Current inventory provides the infrastructure layout. Only the client link is from the recording.
  const nodes = new Map<string, TopologyNode>();
  for (const node of snapshot.nodes.values()) {
    if (node.kind === "network" || node.kind === "eero" || (node.kind === "group" && node.entityId === "unresolved")) {
      nodes.set(node.id, node);
    }
  }
  for (const [id, node] of nodes) {
    const children = node.children.filter((childId) => nodes.has(childId));
    if (node.kind === "group" && children.length === 0) nodes.delete(id);
    else nodes.set(id, { ...node, children });
  }
  const root = nodes.get(snapshot.rootId);
  if (root) nodes.set(root.id, { ...root, children: root.children.filter((id) => nodes.has(id)) });

  const sample = entry.kind === "sample" ? entry.sample : null;
  const parent = sample?.status === "connected" && sample.apId
    ? nodes.get(topologyNodeId(snapshot.networkId, "eero", sample.apId)) : undefined;
  const path: string[] = [];
  if (sample && parent?.kind === "eero") {
    const { band, signalDbm, rxMbps, txMbps } = sample;
    nodes.set(client.id, {
      ...client,
      parentId: parent.id,
      attachedEeroId: parent.entityId,
      historicalEeroId: null,
      link: { kind: band === "wired" ? "wired" : band ? "wireless" : "unknown", provenance: "reported", reason: null },
      device: {
        ...client.device, connected: true, paused: false, blocked: false, ssid: null, band,
        eeroId: parent.entityId, signal: signalDbm === null ? null : { dbm: signalDbm, bars: null },
        link: { rxMbps, txMbps, widthMhz: null, standard: null, snr: null, retryPct: null, streams: null },
        wiredPort: null,
      },
    });
    nodes.set(parent.id, { ...parent, children: [...parent.children, client.id] });
    path.push(client.id);
    let hop: TopologyNode | undefined = parent;
    while (hop?.kind === "eero") {
      path.push(hop.id);
      if (hop.eero.isGateway) break;
      hop = hop.parentId ? nodes.get(hop.parentId) : undefined;
    }
  }
  return { snapshot: { ...snapshot, nodes }, path, attachment: parent?.kind === "eero" ? parent.label : null };
}

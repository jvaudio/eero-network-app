import { useEffect } from "react";

import { useQuery } from "~/app/useCommand";
import type { EeroPort, EeroPorts } from "../../../../core/model";
import type { NetworkTopologySnapshot } from "../../../../core/networkTopology";
import { reportsWiredLink } from "./networkLinkHealth";

type ReadPorts = (eeroId: string, ports: readonly EeroPort[] | undefined) => void;

function PortFeed({ networkId, eeroId, onRead }: { networkId: string; eeroId: string; onRead: ReadPorts }) {
  const { data, error } = useQuery<EeroPorts>("eero.ports.get", { networkId, eero: eeroId }, { poll: true, holdPage: false });
  const ports = !error && data?.eeroId === eeroId ? data.ports : undefined;
  useEffect(() => {
    onRead(eeroId, ports);
    return () => onRead(eeroId, undefined);
  }, [eeroId, ports, onRead]);
  return null;
}

/** Poll only Ethernet endpoints in the topology, using the site's existing port command. */
export function NetworkPortFeeds({ snapshot, onRead }: { snapshot: NetworkTopologySnapshot; onRead: ReadPorts }) {
  const owners = new Set<string>();
  for (const node of snapshot.nodes.values()) {
    if (!reportsWiredLink(node) || !node.parentId || (node.kind === "eero" && node.eero.status === "offline")) continue;
    const parent = snapshot.nodes.get(node.parentId);
    if (parent?.kind === "eero" && parent.eero.kind === "eero") owners.add(parent.entityId);
    if (node.kind === "eero" && node.eero.kind === "eero") owners.add(node.entityId);
  }
  return [...owners].map((eeroId) => <PortFeed key={eeroId} networkId={snapshot.networkId} eeroId={eeroId} onRead={onRead} />);
}

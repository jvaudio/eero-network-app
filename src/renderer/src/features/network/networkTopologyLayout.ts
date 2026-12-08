import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { type MapNode, type MapPoint, type NetworkMapLayout, visibleBranch } from "./networkMapLayout";

const PADDING = 20;
const BRANCH_GAP = 16;
const TIER_GAP = 58;
const CLIENT_WIDTH = 83;
const CLIENT_HEIGHT = 63;
const CLIENT_ROW_GAP = 10;
const TRACK_GAP = 3;

type Branch = {
  node: TopologyNode;
  children: Branch[];
  clients: ReturnType<typeof visibleBranch>["clients"];
  clientRows: number;
  clientColumns: number;
  leftSpan: number;
  gatewayId?: string;
  width: number;
  height: number;
};

function fanPath(start: MapPoint, end: MapPoint) {
  const bend = (start.y + end.y) / 2;
  return `M ${start.x} ${start.y} C ${start.x} ${bend}, ${end.x} ${bend}, ${end.x} ${end.y}`;
}

/** An icon-led topology with curved connections and a small array of clients beneath each attachment. */
export function layoutNetworkTopology(
  snapshot: NetworkTopologySnapshot,
  includedIds: ReadonlySet<string> | null,
  expanded: ReadonlySet<string>,
  selectedId: string | null,
  compact: boolean,
): NetworkMapLayout {
  const layout: NetworkMapLayout = {
    nodes: new Map(), edges: [], expansions: [], expansionPaths: [], hubId: null, width: 1, height: 1,
  };
  const root = snapshot.nodes.get(snapshot.rootId);
  if (!root || (includedIds && !includedIds.has(root.id))) return layout;

  const maxColumns = compact ? 2 : 3;
  const spacing = (count: number) => Math.max(0, count - 1) * BRANCH_GAP;
  function build(node: TopologyNode): Branch {
    const { children: infrastructure, clients } = visibleBranch(snapshot, node, includedIds, expanded, selectedId);
    // Put exception branches on either side of the gateway so they read separately from the live mesh.
    const ordered = node.kind === "network" ? infrastructure.toSorted((a, b) => rootOrder(a) - rootOrder(b)) : infrastructure;
    const children = ordered.map(build);
    const clientColumns = Math.min(maxColumns, Math.ceil(clients.length / 2));
    const clientRows = clientColumns ? Math.ceil(clients.length / clientColumns) : 0;
    const lanesWidth = clientColumns * (CLIENT_WIDTH + Math.max(0, clientRows - 1) * TRACK_GAP);
    const childrenWidth = children.reduce((sum, child) => sum + child.width, 0) + lanesWidth +
      spacing(children.length + clientColumns);
    const gatewayIndex = node.kind === "network" ? children.findIndex(({ node: child }) => child.kind === "eero" && child.eero.isGateway) : -1;
    const gateway = children[gatewayIndex];
    const leftSpan = gateway ? children.slice(0, gatewayIndex).reduce((span, child) => span + child.width + BRANCH_GAP, 0) + gateway.width / 2 : childrenWidth / 2;
    const centeredWidth = 2 * Math.max(leftSpan, childrenWidth - leftSpan);
    const width = node.kind === "network" ? 132 : 106;
    const height = 72;
    return { node, children, clients, clientRows, clientColumns, leftSpan, gatewayId: gateway?.node.id, width: Math.max(width, centeredWidth), height };
  }

  let bottom = PADDING;
  function place(branch: Branch, left: number, y: number): MapNode {
    const { node, children, clients, clientRows, clientColumns, leftSpan, gatewayId, width, height } = branch;
    const center = left + width / 2;
    const nodeWidth = node.kind === "network" ? 132 : 106;
    const card = { node, x: center - nodeWidth / 2, y, width: nodeWidth, height };
    const origin = { x: center, y: y + height };
    const nextY = origin.y + TIER_GAP;
    layout.nodes.set(node.id, card);
    bottom = Math.max(bottom, origin.y);
    if (gatewayId) layout.hubId = gatewayId;

    let offset = center - leftSpan;
    for (const child of children) {
      const target = place(child, offset, nextY);
      const end = { x: target.x + target.width / 2, y: target.y };
      layout.edges.push({ node: target.node, points: [origin, end], path: fanPath(origin, end) });
      offset += child.width + BRANCH_GAP;
    }

    const laneWidth = CLIENT_WIDTH + Math.max(0, clientRows - 1) * TRACK_GAP;
    for (let column = 0; column < clientColumns; column++) {
      for (let row = 0; row < clientRows; row++) {
        const client = clients[row * clientColumns + column];
        if (!client) break;
        const rect = { x: offset + laneWidth - CLIENT_WIDTH, y: nextY + row * (CLIENT_HEIGHT + CLIENT_ROW_GAP),
          width: CLIENT_WIDTH, height: CLIENT_HEIGHT };
        bottom = Math.max(bottom, rect.y + rect.height);
        const end = row === 0
          ? { x: rect.x + rect.width / 2, y: rect.y }
          : { x: rect.x + ("kind" in client ? (CLIENT_WIDTH - 34) / 2 : 0), y: rect.y + 16 };
        const rail = rect.x - row * TRACK_GAP;
        const firstBend = { x: rail, y: nextY };
        const turn = { x: rail, y: end.y - 10 };
        const tracks = row === 0 ? [origin, end] : [origin, firstBend, turn, end];
        const path = row === 0 ? fanPath(origin, end)
          : `${fanPath(origin, firstBend)} L ${turn.x} ${turn.y} Q ${turn.x} ${end.y}, ${end.x} ${end.y}`;
        if ("kind" in client) {
          layout.nodes.set(client.id, { node: client, ...rect });
          layout.edges.push({ node: client, points: tracks, path });
        } else {
          layout.expansions.push({ ...client, ...rect });
          layout.expansionPaths.push(path);
        }
      }
      offset += laneWidth + BRANCH_GAP;
    }
    return card;
  }

  const tree = build(root);
  place(tree, PADDING, PADDING);
  return { ...layout, hubId: layout.hubId ?? root.id, width: tree.width + 2 * PADDING, height: bottom + PADDING };
}

function rootOrder(node: TopologyNode) {
  if (node.kind !== "group") return 0;
  return node.entityId === "offline" ? -1 : 1;
}

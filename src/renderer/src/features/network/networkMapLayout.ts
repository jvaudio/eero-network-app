import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";

const PADDING = 20;
const BRANCH_GAP = 18;
const TIER_GAP = 56;
const CLIENT_ROW_GAP = 13;
const CLIENT_LEAD = 12;
const TRACK_GAP = 4;
const BEND_INSET = 12;
const CLIENT_SIZE = { width: 116, height: 29 };
const INITIAL_CLIENTS = 12;

export type NetworkMapGroup = {
  node: Extract<TopologyNode, { kind: "eero" | "group" }>;
  clients: Extract<TopologyNode, { kind: "device" }>[];
  upstream: string | null;
};

/** Group only direct client attachments. A satellite's upstream is separate from its own clients. */
export function groupNetworkMap(snapshot: NetworkTopologySnapshot, includedIds: ReadonlySet<string> | null) {
  const gateways: NetworkMapGroup[] = [];
  const meshNodes: NetworkMapGroup[] = [];
  const unattached: NetworkMapGroup[] = [];
  for (const node of snapshot.nodes.values()) {
    if ((node.kind !== "eero" && node.kind !== "group") || (includedIds && !includedIds.has(node.id))) continue;
    const clients = node.children.flatMap((id) => {
      const client = snapshot.nodes.get(id);
      return client?.kind === "device" && (!includedIds || includedIds.has(id)) ? [client] : [];
    });
    const parent = node.parentId ? snapshot.nodes.get(node.parentId) : undefined;
    const upstream = parent?.kind === "eero" ? parent.label : null;
    const group = { node, clients, upstream };
    if (node.kind === "group") {
      if (clients.length) unattached.push(group);
    } else if (node.eero.isGateway) gateways.push(group);
    else meshNodes.push(group);
  }
  return { gateways, meshNodes, unattached };
}

export function fitNetworkMap(layout: MapSize, viewport: MapSize, maxScale = 3): number {
  if (!viewport.width || !viewport.height) return 1;
  return Math.min(maxScale, viewport.width / layout.width, viewport.height / layout.height);
}

export type MapSize = { width: number; height: number };
export type MapPoint = { x: number; y: number };
type MapRect = MapSize & MapPoint;
export type MapNode = MapRect & { node: TopologyNode };
export type MapEdge = { node: TopologyNode; points: MapPoint[]; path?: string };
type Expansion = { id: string; label: string; remaining: number; expanded: boolean };
export type MapExpansion = MapRect & Expansion;
export type NetworkMapLayout = MapSize & {
  nodes: Map<string, MapNode>;
  edges: MapEdge[];
  expansions: MapExpansion[];
  expansionPaths: string[];
  hubId: string | null;
};
type Destination = { rail: number; end: MapPoint; node?: TopologyNode };

type Branch = {
  node: TopologyNode;
  size: MapSize;
  children: Branch[];
  clients: (TopologyNode | Expansion)[];
  rows: number;
  columns: { count: number; width: number }[];
  childrenWidth: number;
  width: number;
};
const NO_EXPANSIONS: ReadonlySet<string> = new Set();

export function visibleBranch(snapshot: NetworkTopologySnapshot, node: TopologyNode, includedIds: ReadonlySet<string> | null,
  expanded: ReadonlySet<string>, selectedId: string | null, limit = INITIAL_CLIENTS) {
  const children: TopologyNode[] = [];
  const allClients: TopologyNode[] = [];
  for (const id of node.children) {
    const child = snapshot.nodes.get(id);
    if (!child || (includedIds && !includedIds.has(id))) continue;
    (child.kind === "device" ? allClients : children).push(child);
  }
  const showAll = expanded.has(node.id);
  const clients: (TopologyNode | Expansion)[] = showAll ? allClients : allClients.slice(0, limit);
  const selected = allClients.find((client) => client.id === selectedId);
  if (!showAll && selected && !clients.includes(selected)) clients[limit - 1] = selected;
  if (allClients.length > limit) clients.push({ id: node.id, label: node.label, remaining: allClients.length - limit, expanded: showAll });
  return { children, clients };
}

function branchSize(node: TopologyNode): MapSize {
  if (node.kind === "network") return { width: 142, height: 36 };
  if (node.kind === "eero" && node.eero.isGateway) return { width: 148, height: 46 };
  return { width: 132, height: 42 };
}

function routeConnections(parent: MapNode, destinations: Destination[], gap: number) {
  const center = parent.x + parent.width / 2;
  const baseY = parent.y + parent.height;
  const intervals = destinations.length - 1;
  const pitch = Math.min(6, (parent.width - 2 * BEND_INSET) / Math.max(1, intervals));
  const firstBend = baseY + (gap - intervals * TRACK_GAP) / 2;
  // Match source order to the exits. Bend the outer lines first so routes on the same side nest.
  const ordered = destinations.toSorted((a, b) => a.rail - b.rail)
    .map((target, i) => ({ ...target, port: center + (i - intervals / 2) * pitch }))
    .sort((a, b) => Math.abs(b.rail - center) - Math.abs(a.rail - center));

  return ordered.map(({ rail, end, node, port }, i) => {
    const bend = firstBend + i * TRACK_GAP;
    const points = [{ x: port, y: baseY }, { x: port, y: bend }, { x: rail, y: bend }, { x: rail, y: end.y }, end];
    return { node, points: points.filter(({ x, y }, index) => !index || x !== points[index - 1]?.x || y !== points[index - 1]?.y) };
  });
}

export function linePath(points: readonly MapPoint[]): string {
  return points.map(({ x, y }, index) => `${index ? "L" : "M"} ${x} ${y}`).join(" ");
}

export function layoutNetworkMap(
  snapshot: NetworkTopologySnapshot,
  includedIds: ReadonlySet<string> | null,
  expanded: ReadonlySet<string> = NO_EXPANSIONS,
  selectedId: string | null = null,
  compact = false,
): NetworkMapLayout {
  const nodes = new Map<string, MapNode>();
  const edges: MapEdge[] = [];
  const expansions: MapExpansion[] = [];
  const expansionPaths: string[] = [];
  const root = snapshot.nodes.get(snapshot.rootId);
  if (!root || (includedIds && !includedIds.has(root.id))) {
    return { nodes, edges, expansions, expansionPaths, hubId: null, width: 1, height: 1 };
  }

  const gateway = root.children.map((id) => snapshot.nodes.get(id)).find((node) =>
    node?.kind === "eero" && node.eero.isGateway && (!includedIds || includedIds.has(node.id)));

  function buildBranch(node: TopologyNode): Branch {
    const { children: visibleChildren, clients } = visibleBranch(snapshot, node, includedIds, expanded, selectedId);
    const children = visibleChildren.map(buildBranch);

    // Short client columns preserve the hierarchy without sending every leaf across a single tier.
    const columnCount = Math.min(3, Math.ceil(clients.length / (compact ? 11 : 7)));
    const rows = columnCount ? Math.ceil(clients.length / columnCount) : 0;
    const columns = Array.from({ length: columnCount }, (_, index) => {
      const count = Math.min(rows, clients.length - index * rows);
      return { count, width: CLIENT_SIZE.width + CLIENT_LEAD + (count - 1) * TRACK_GAP };
    });
    const childrenWidth = children.reduce((width, child) => width + child.width, 0) +
      columns.reduce((width, column) => width + column.width, 0) +
      Math.max(0, children.length + columnCount - 1) * BRANCH_GAP;
    const size = branchSize(node);
    return { node, size, children, clients, rows, columns, childrenWidth, width: Math.max(size.width, childrenWidth) };
  }

  let bottom = PADDING;
  function place(branch: Branch, left: number, y: number): MapNode {
    const { node, size, width, childrenWidth, children, clients, rows, columns } = branch;
    const center = left + width / 2;
    const card = { node, ...size, x: center - size.width / 2, y };
    nodes.set(node.id, card);
    bottom = Math.max(bottom, y + size.height);
    const destinationCount = children.length + clients.length;
    const gap = Math.max(TIER_GAP, (destinationCount - 1) * TRACK_GAP + 2 * BEND_INSET);
    const nextY = y + size.height + gap;
    const destinations: Destination[] = [];

    let offset = center - childrenWidth / 2;
    for (const child of children) {
      const childCard = place(child, offset, nextY);
      const x = childCard.x + childCard.width / 2;
      destinations.push({ node: child.node, rail: x, end: { x, y: childCard.y } });
      offset += child.width + BRANCH_GAP;
    }

    for (const [index, column] of columns.entries()) {
      for (let row = 0; row < column.count; row++) {
        const client = clients[index * rows + row]!;
        const rect = { ...CLIENT_SIZE, x: offset + column.width - CLIENT_SIZE.width,
          y: nextY + row * (CLIENT_SIZE.height + CLIENT_ROW_GAP) };
        // Give the upper clients the innermost rails so their shorter leads leave the lower routes clear.
        const rail = offset + (column.count - 1 - row) * TRACK_GAP;
        const end = { x: rect.x, y: rect.y + rect.height / 2 };
        bottom = Math.max(bottom, rect.y + rect.height);
        if ("kind" in client) {
          nodes.set(client.id, { ...rect, node: client });
          destinations.push({ node: client, rail, end });
        } else {
          expansions.push({ ...rect, ...client });
          destinations.push({ rail, end });
        }
      }
      offset += column.width + BRANCH_GAP;
    }
    for (const { node: child, points } of routeConnections(card, destinations, gap)) {
      if (child) edges.push({ node: child, points });
      else expansionPaths.push(linePath(points));
    }
    return card;
  }

  const tree = buildBranch(root);
  place(tree, PADDING, PADDING);
  return { nodes, edges, expansions, expansionPaths, hubId: gateway?.id ?? root.id, width: tree.width + 2 * PADDING, height: bottom + PADDING };
}

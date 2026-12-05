import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";

export const MAP_NODE_WIDTH = 208;
export const MAP_NODE_HEIGHT = 76;
const COLUMN_STEP = MAP_NODE_WIDTH + 84;
const ROW_STEP = MAP_NODE_HEIGHT + 12;
const PADDING = 20;
const INITIAL_PATH_WIDTH = MAP_NODE_WIDTH + COLUMN_STEP * 3 + PADDING * 2;
const MIN_INITIAL_ZOOM = 0.8;

/** Allow room for a network-to-client path while keeping the labels readable. */
export function initialNetworkMapZoom(layoutWidth: number, viewportWidth: number): number {
  if (viewportWidth <= 0) return 1;
  const pathWidth = Math.min(layoutWidth, INITIAL_PATH_WIDTH);
  return Math.min(1, Math.max(MIN_INITIAL_ZOOM, viewportWidth / pathWidth));
}

interface MapPoint {
  x: number;
  y: number;
}

interface MapNode extends MapPoint {
  node: TopologyNode;
}

interface MapEdge {
  node: TopologyNode;
  start: MapPoint;
  end: MapPoint;
}

export function layoutNetworkMap(
  snapshot: NetworkTopologySnapshot,
  includedIds: ReadonlySet<string> | null,
) {
  const nodes = new Map<string, MapNode>();
  const edges: MapEdge[] = [];
  const pending = [{ id: snapshot.rootId, depth: 0 }];
  let row = 0;
  let lastDepth = 0;

  // Start each parent on its first child's row and keep each branch contiguous.
  // An explicit stack lets the renderer handle deep topologies without recursion.
  while (pending.length > 0) {
    const next = pending.pop()!;
    const node = snapshot.nodes.get(next.id);
    if (!node || nodes.has(node.id) || (includedIds && !includedIds.has(node.id))) continue;
    const children = node.children.filter((id) => snapshot.nodes.has(id) && (!includedIds || includedIds.has(id)));
    const x = PADDING + next.depth * COLUMN_STEP;
    const y = PADDING + row * ROW_STEP;
    nodes.set(node.id, { node, x, y });
    lastDepth = Math.max(next.depth, lastDepth);

    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent) {
      edges.push({
        node,
        start: { x: parent.x + MAP_NODE_WIDTH, y: parent.y + MAP_NODE_HEIGHT / 2 },
        end: { x, y: y + MAP_NODE_HEIGHT / 2 },
      });
    }

    if (!children.length) row += 1;
    for (const id of children.toReversed()) pending.push({ id, depth: next.depth + 1 });
  }

  return {
    nodes,
    edges,
    width: 2 * PADDING + lastDepth * COLUMN_STEP + MAP_NODE_WIDTH,
    height: 2 * PADDING + Math.max(row - 1, 0) * ROW_STEP + MAP_NODE_HEIGHT,
  };
}

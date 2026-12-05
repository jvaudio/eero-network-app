import { describe, expect, it } from "vitest";

import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { initialNetworkMapZoom, layoutNetworkMap, MAP_NODE_HEIGHT, MAP_NODE_WIDTH } from "./networkMapLayout";

function topology(entries: Array<[id: string, parentId: string | null]>): NetworkTopologySnapshot {
  // Layout depends on the normalized relationships and is independent of each node's inventory payload.
  const nodes = new Map<string, TopologyNode>(entries.map(([id, parentId]) => [id, {
    id,
    entityId: id,
    label: id,
    kind: "network",
    network: undefined,
    parentId,
    children: entries.filter((entry) => entry[1] === id).map((entry) => entry[0]),
    link: { kind: "unknown", provenance: "none", reason: null },
  }]));
  return { networkId: "network", rootId: "network", nodes, freshness: {} };
}

describe("network map layout", () => {
  it("makes space for a client beyond two mesh hops without reducing all labels to fit the whole map", () => {
    expect(initialNetworkMapZoom(1416, 902)).toBeCloseTo(0.802, 3);
    expect(initialNetworkMapZoom(1416, 480)).toBe(0.8);
    expect(initialNetworkMapZoom(536, 902)).toBe(1);
    expect(initialNetworkMapZoom(1416, 0)).toBe(1);
  });

  it("preserves multihop paths and places unresolved branches on a separate row", () => {
    const snapshot = topology([
      ["network", null],
      ["gateway", "network"],
      ["satellite", "gateway"],
      ["wireless-client", "satellite"],
      ["wired-client", "gateway"],
      ["unresolved", "network"],
      ["orphan", "unresolved"],
    ]);
    const { nodes, edges } = layoutNetworkMap(snapshot, null);

    expect([...nodes.keys()]).toEqual([
      "network", "gateway", "satellite", "wireless-client", "wired-client", "unresolved", "orphan",
    ]);
    expect(edges.map(({ node }) => [node.parentId, node.id])).toEqual([
      ["network", "gateway"],
      ["gateway", "satellite"],
      ["satellite", "wireless-client"],
      ["gateway", "wired-client"],
      ["network", "unresolved"],
      ["unresolved", "orphan"],
    ]);
    expect(nodes.get("satellite")?.x).toBeGreaterThan(nodes.get("gateway")!.x + MAP_NODE_WIDTH);
    expect(nodes.get("unresolved")?.y).toBeGreaterThan(nodes.get("wired-client")!.y + MAP_NODE_HEIGHT);
  });

  it("draws only matches and the ancestors supplied by a filter", () => {
    const snapshot = topology([
      ["network", null],
      ["gateway", "network"],
      ["satellite", "gateway"],
      ["selected", "satellite"],
      ["other", "satellite"],
    ]);
    const includedIds = new Set(["network", "gateway", "satellite", "selected"]);
    const { nodes, edges } = layoutNetworkMap(snapshot, includedIds);

    expect([...nodes.keys()]).toEqual([...includedIds]);
    expect(edges.map(({ node }) => node.id)).toEqual(["gateway", "satellite", "selected"]);
  });

  it("keeps all 500 client cards distinct and within the fit bounds", () => {
    const clients = Array.from({ length: 500 }, (_, i): [string, string] => [`client-${i}`, "gateway"]);
    const snapshot = topology([["network", null], ["gateway", "network"], ...clients]);
    const { nodes, edges, width, height } = layoutNetworkMap(snapshot, null);
    const cards = clients.map(([id]) => nodes.get(id)!);

    expect(nodes.size).toBe(502);
    expect(edges).toHaveLength(501);
    expect(new Set(cards.map(({ y }) => y)).size).toBe(500);
    for (const [index, card] of cards.entries()) {
      expect(card.x + MAP_NODE_WIDTH).toBeLessThan(width);
      expect(card.y + MAP_NODE_HEIGHT).toBeLessThan(height);
      if (index > 0) expect(card.y - cards[index - 1]!.y).toBeGreaterThan(MAP_NODE_HEIGHT);
    }
  });
});

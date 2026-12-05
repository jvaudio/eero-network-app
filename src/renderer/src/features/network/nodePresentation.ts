import { FolderTree, Network, type LucideIcon } from "lucide-react";

import { bandLabel } from "~/components/ui/band-badge";
import { networkStatus, type StatusTone } from "~/components/ui/status";
import { deviceIcon, eeroIcon } from "~/lib/deviceIcons";
import type { TopologyNode } from "../../../../core/networkTopology";

export function topologyIcon(node: TopologyNode): LucideIcon {
  switch (node.kind) {
    case "network": return Network;
    case "group": return FolderTree;
    case "eero": return eeroIcon(node.eero);
    case "device": return deviceIcon(node.device);
  }
}

export function topologyStatus(node: Exclude<TopologyNode, { kind: "group" }>): { tone: StatusTone; label: string } {
  if (node.kind === "network") return networkStatus(node.network?.status);
  if (node.kind === "eero") return networkStatus(node.eero.status);
  if (node.device.blocked) return { tone: "destructive", label: "Blocked" };
  if (node.device.paused) return { tone: "warning", label: "Paused" };
  return node.device.connected ? { tone: "success", label: "Connected" } : { tone: "muted", label: "Offline" };
}

export function topologyCaption(node: TopologyNode): string | null {
  if (node.kind === "group") return null;
  const status = topologyStatus(node).label;
  if (node.kind === "network") return status;
  if (node.kind === "eero") return [node.role, status, node.link.reason].filter(Boolean).join(" · ");
  const connection = node.link.kind === "wired" ? "Ethernet" : node.device.band ? bandLabel(node.device.band) : null;
  return [status, node.link.reason ?? connection, node.device.ssid === "guest" ? "Guest" : null].filter(Boolean).join(" · ");
}

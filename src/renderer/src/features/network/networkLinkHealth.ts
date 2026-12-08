import type { EeroPort } from "../../../../core/model";
import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { signalQuality } from "../../../../core/signal";

export type NetworkPorts = ReadonlyMap<string, readonly EeroPort[]>;
export type WiredLink = {
  state: "connected" | "slow" | "disconnected";
  speedMbps: number | null;
  supportedMbps: number | null;
};

export const WIRED_STATE_LABEL = {
  connected: "Connected", slow: "Below port speed", disconnected: "Disconnected",
} satisfies Record<WiredLink["state"], string>;

export function lastKnownWired(node: TopologyNode): boolean {
  if (node.kind !== "device" || node.device.connected) return false;
  const { lastKnownBand, band, wiredPort } = node.device;
  return (lastKnownBand ?? band ?? (wiredPort ? "wired" : null)) === "wired";
}

export function reportsWiredLink(node: TopologyNode): boolean {
  return node.link.provenance === "reported" && node.link.kind === "wired";
}

export function networkMapLinkStyle(node: TopologyNode) {
  if (reportsWiredLink(node) || lastKnownWired(node)) return "wired";
  if (node.link.provenance === "reported" && node.link.kind === "wireless") return "wireless";
  return "neutral";
}

function findPort(ports: readonly EeroPort[] | undefined, peer: TopologyNode, number?: number): EeroPort | undefined {
  const candidates = ports?.filter((port) => !port.isWan && (number !== undefined ? port.number === number
    : port.attachments.some((item) => peer.kind === "device" ? item.deviceId === peer.entityId : item.eeroId === peer.entityId)));
  return candidates?.length === 1 ? candidates[0] : undefined;
}

function slowerSpeed(first: number | null | undefined, second: number | null | undefined) {
  return first == null ? second ?? null : second == null ? first : Math.min(first, second);
}

export function wiredLinkFor(node: TopologyNode, snapshot: NetworkTopologySnapshot, ports: NetworkPorts): WiredLink | null {
  if (lastKnownWired(node)) return { state: "disconnected", speedMbps: null, supportedMbps: null };
  if (!reportsWiredLink(node)) return null;
  const parent = node.parentId ? snapshot.nodes.get(node.parentId) : undefined;
  if (parent?.kind !== "eero") return null;

  const reportedPort = node.kind === "device" ? node.device.wiredPort : null;
  const local = findPort(ports.get(parent.entityId), node, reportedPort?.port);
  const peer = node.kind === "eero" ? findPort(ports.get(node.entityId), parent) : undefined;
  const supportedMbps = slowerSpeed(local?.supportedMbps, peer?.supportedMbps);
  if ((node.kind === "eero" && node.eero.status === "offline") ||
    (local && local.status !== "up") || (peer && peer.status !== "up")) {
    return { state: "disconnected", speedMbps: null, supportedMbps };
  }

  const connected = local?.status === "up" || peer?.status === "up" || (node.kind === "device" && node.device.connected) ||
    (node.kind === "eero" && (node.eero.status === "online" || node.eero.status === "degraded"));
  if (!connected) return null;
  const clientSpeed = reportedPort?.speedMbps ?? 0;
  const speedMbps = slowerSpeed(local?.speedMbps ?? (clientSpeed > 0 ? clientSpeed : null), peer?.speedMbps);
  const state = speedMbps !== null && supportedMbps !== null && speedMbps < supportedMbps ? "slow" : "connected";
  return { state, speedMbps, supportedMbps };
}

export function networkMapSignal(node: TopologyNode): "strong" | "medium" | "weak" | null {
  if (networkMapLinkStyle(node) !== "wireless") return null;
  if (node.kind === "eero" && node.eero.status !== "online") return null;
  const bars = node.kind === "eero" ? node.eero.meshBars : node.kind === "device" ? node.device.signal?.bars : null;
  const dbm = node.kind === "device" ? node.device.signal?.dbm : node.kind === "eero" ? node.eero.signalDbm : null;
  if (node.kind === "eero" && bars != null) return bars >= 3 ? "strong" : bars === 2 ? "medium" : "weak";
  if (dbm != null) {
    const quality = signalQuality(dbm);
    return quality === "weak" ? "weak" : quality === "fair" ? "medium" : "strong";
  }
  return bars == null ? null : bars >= 3 ? "strong" : bars === 2 ? "medium" : "weak";
}

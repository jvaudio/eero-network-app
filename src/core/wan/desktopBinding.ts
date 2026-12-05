import { createHash, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { z } from "zod";
import type { Eero, Network, Routing } from "../model";
import type { MonitoringData } from "../monitoring/types";
import { wakeSubnet } from "../wake";
import { WAN_PROBE_VIEWPOINT_PREFERENCE } from "./monitoring";

export type DesktopWanLan = {
  interfaceName: string;
  sourceIp: string;
  gatewayIp: string;
  gatewayMac: string;
  prefixLength: number;
};

export const DESKTOP_WAN_BINDING_PREFERENCE = "wanDesktopBinding";
export const DESKTOP_WAN_BOUND_AT = "wanProbeBoundAt";
const desktopViewpoint = /^desktop:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const schema = z.strictObject({
  version: z.literal(1),
  viewpoint: z.string().regex(desktopViewpoint),
  lanFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export type DesktopWanBinding = z.infer<typeof schema>;

function normalizeMac(input: string | null): string | null {
  if (!input) return null;
  const hex = input.trim().replace(/[:-]/g, "").toLowerCase();
  if (!/^[a-f0-9]{12}$/.test(hex) || hex === "000000000000" || (Number.parseInt(hex.slice(0, 2), 16) & 1)) return null;
  return hex;
}

function privateIpv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split(".").map(Number);
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second !== undefined && second >= 16 && second <= 31);
}

function fingerprint(networkId: string, lan: DesktopWanLan): string {
  return createHash("sha256").update(JSON.stringify([
    networkId, lan.interfaceName, lan.sourceIp, lan.gatewayIp, normalizeMac(lan.gatewayMac), lan.prefixLength,
  ])).digest("hex");
}

/** Pair only a verified on-link gateway whose address, prefix and MAC match the selected eero NAT site. */
export function bindDesktopWan(
  networkId: string,
  network: Pick<Network, "id" | "connectionMode">,
  routing: Pick<Routing, "lan">,
  eeros: readonly Pick<Eero, "isGateway" | "kind" | "mac">[],
  proof: DesktopWanLan,
): DesktopWanBinding | null {
  if (network.id !== networkId || network.connectionMode !== "nat" || !routing.lan ||
      !privateIpv4(proof.gatewayIp) || !privateIpv4(proof.sourceIp)) return null;
  const gateways = eeros.filter((eero) => eero.isGateway);
  const gateway = gateways[0];
  const observedMac = normalizeMac(proof.gatewayMac);
  if (gateways.length !== 1 || gateway?.kind !== "eero" || !observedMac || normalizeMac(gateway.mac) !== observedMac ||
      eeros.some((eero) => eero !== gateway && normalizeMac(eero.mac) === observedMac) ||
      routing.lan.gateway !== proof.gatewayIp || Number(routing.lan.subnet.split("/")[1]) !== proof.prefixLength) return null;
  const subnet = wakeSubnet({ subnet: routing.lan.subnet, gatewayIp: routing.lan.gateway });
  if (!subnet?.containsHost(proof.sourceIp) || !proof.interfaceName) return null;
  return { version: 1, viewpoint: `desktop:${randomUUID()}`, lanFingerprint: fingerprint(networkId, proof) };
}

export function desktopWanBinding(preferences: MonitoringData): DesktopWanBinding | null {
  const value = schema.safeParse(preferences[DESKTOP_WAN_BINDING_PREFERENCE]);
  return value.success && preferences[WAN_PROBE_VIEWPOINT_PREFERENCE] === value.data.viewpoint ? value.data : null;
}

export function usesDesktopWanCadence(preferences: MonitoringData): boolean {
  const viewpoint = preferences[WAN_PROBE_VIEWPOINT_PREFERENCE];
  return typeof viewpoint === "string" && desktopViewpoint.test(viewpoint);
}

export function matchesDesktopWan(networkId: string, binding: DesktopWanBinding, proof: DesktopWanLan): boolean {
  return !!normalizeMac(proof.gatewayMac) && privateIpv4(proof.sourceIp) && fingerprint(networkId, proof) === binding.lanFingerprint;
}

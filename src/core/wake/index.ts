import { isIPv4 } from "node:net";
import { CommandError } from "../errors";
import type { Device } from "../model";

export type WakeDevice = Pick<
  Device,
  "id" | "name" | "mac" | "privateMac" | "ipv4" | "connected" | "ssid" | "band" | "blocked" | "paused"
> & { lastKnownBand?: Device["band"] };

export type WakeLan = { subnet: string | null; gatewayIp: string | null };
export type WakeRoute = { interfaceName: string; sourceIp: string; broadcastIp: string };
export type WakeRouteInput = { lan: WakeLan; devices: readonly WakeDevice[] };
export type WakeTransport = {
  resolveRoute(input: WakeRouteInput): Promise<WakeRoute | null>;
  send(route: WakeRoute, mac: string): Promise<void>;
};

export type WakeAvailability = { eligible: true } | { eligible: false; reason: string };
export type WakeResult = { siteId: string; deviceId: string; status: "sent"; onlineConfirmed: false };

function macHex(mac: string): string | null {
  if (/^[0-9a-f]{12}$/i.test(mac)) return mac.toLowerCase();
  if (/^[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/i.test(mac)) {
    return mac.replace(/[:-]/g, "").toLowerCase();
  }
  return null;
}

function targetMac(device: WakeDevice): string | null {
  const hex = macHex(device.mac);
  if (!hex || device.privateMac || hex === "000000000000") return null;
  return (Number.parseInt(hex.slice(0, 2), 16) & 3) === 0 ? hex : null;
}

type WakeTarget = { eligible: true; device: WakeDevice; mac: string } | { eligible: false; reason: string };

function findWakeTarget(devices: readonly WakeDevice[], deviceId: string): WakeTarget {
  const matches = devices.filter((device) => device.id === deviceId);
  const [device] = matches;
  if (matches.length !== 1 || !device) return { eligible: false, reason: "This device is not uniquely identified on the selected network." };
  if (device.connected || device.blocked || device.paused || device.ssid !== "main") {
    return { eligible: false, reason: "Wake requires an offline device on the main network that is neither paused nor blocked." };
  }
  const band = device.lastKnownBand ?? device.band;
  if (band !== "wired") return { eligible: false, reason: "The selected network has no wired connection record for this device." };
  const mac = targetMac(device);
  if (!mac || devices.some((other) => other !== device && macHex(other.mac) === mac)) {
    return { eligible: false, reason: "Wake requires a unique permanent hardware address in the selected network's inventory." };
  }
  return { eligible: true, device, mac };
}

export function assessWakeTarget(devices: readonly WakeDevice[], deviceId: string): WakeAvailability {
  const target = findWakeTarget(devices, deviceId);
  return target.eligible ? { eligible: true } : target;
}

function ipv4Number(ip: string): number | null {
  if (!isIPv4(ip)) return null;
  return ip.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function ipv4String(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

function allowedLanAddress(value: number): boolean {
  const first = value >>> 24;
  return first > 0 && first !== 127 && first < 224 && (value >>> 16) !== 0xa9fe;
}

export function wakeSubnet(lan: WakeLan) {
  const match = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(lan.subnet ?? "");
  const network = ipv4Number(match?.[1] ?? "");
  const gateway = ipv4Number(lan.gatewayIp ?? "");
  const prefix = Number(match?.[2]);
  if (network === null || gateway === null || prefix < 1 || prefix > 30) return null;
  const blockSize = 2 ** (32 - prefix);
  const netmask = 2 ** 32 - blockSize;
  const broadcast = network + blockSize - 1;
  if (network % blockSize !== 0 || gateway <= network || gateway >= broadcast) return null;
  if (!allowedLanAddress(network) || !allowedLanAddress(broadcast) || !allowedLanAddress(gateway)) return null;
  return {
    netmask: ipv4String(netmask),
    broadcastIp: ipv4String(broadcast),
    overlaps(ip: string, mask: string) {
      const address = ipv4Number(ip);
      const netmask = ipv4Number(mask);
      if (address === null || netmask === null) return false;
      const size = 2 ** 32 - netmask;
      if (!Number.isInteger(Math.log2(size))) return false;
      const start = Math.floor(address / size) * size;
      return start <= broadcast && start + size - 1 >= network;
    },
    containsHost(ip: string) {
      const value = ipv4Number(ip);
      return value !== null && value > network && value < broadcast && value !== gateway && allowedLanAddress(value);
    },
  };
}

export type WakeInterface = {
  name: string;
  sourceIp: string;
  netmask: string;
  mac: string;
  internal: boolean;
};

/** Require an inventory match for the desktop NIC even when subnets on separate sites overlap. */
export function selectWakeInterface(input: WakeRouteInput, interfaces: readonly WakeInterface[]): WakeRoute | null {
  const subnet = wakeSubnet(input.lan);
  if (!subnet) return null;

  const overlapping = interfaces.filter((entry) => !entry.internal && subnet.overlaps(entry.sourceIp, entry.netmask));
  const [entry] = overlapping;
  if (overlapping.length !== 1 || !entry || !subnet.containsHost(entry.sourceIp) || entry.netmask !== subnet.netmask) {
    return null;
  }
  const mac = macHex(entry.mac);
  if (!mac || mac === "000000000000" || (Number.parseInt(mac.slice(0, 2), 16) & 1) !== 0) return null;
  const matches = input.devices.filter((device) => macHex(device.mac) === mac);
  const [device] = matches;
  if (matches.length !== 1 || !device || device.ipv4 !== entry.sourceIp ||
      !device.connected || device.blocked || device.paused || device.ssid !== "main") return null;

  return { interfaceName: entry.name, sourceIp: entry.sourceIp, broadcastIp: subnet.broadcastIp };
}

export async function resolveWakeDeviceRoute(
  input: WakeRouteInput & { deviceId: string; transport: WakeTransport },
): Promise<WakeAvailability> {
  const available = await prepareWake(input);
  return available.eligible ? { eligible: true } : available;
}

async function prepareWake(input: WakeRouteInput & { deviceId: string; transport: WakeTransport }) {
  const target = findWakeTarget(input.devices, input.deviceId);
  if (!target.eligible) return target;

  const reason = "A local route to the selected network could not be verified.";
  const subnet = wakeSubnet(input.lan);
  if (!subnet || (target.device.ipv4 !== null && !subnet.containsHost(target.device.ipv4))) {
    return { eligible: false, reason } as const;
  }

  const route = await input.transport.resolveRoute({ lan: input.lan, devices: input.devices });
  if (!route || route.broadcastIp !== subnet.broadcastIp || !subnet.containsHost(route.sourceIp) ||
      route.sourceIp === target.device.ipv4 || !route.interfaceName) {
    return { eligible: false, reason } as const;
  }

  return { ...target, route };
}

export async function wakeDevice(
  input: WakeRouteInput & { siteId: string; deviceId: string; confirmed: boolean; transport: WakeTransport },
): Promise<WakeResult> {
  if (input.confirmed !== true) throw new CommandError("needs_confirm", "Confirm sending a wake request to this device.");
  const target = await prepareWake(input);
  if (!target.eligible) throw new CommandError("bad_params", target.reason);
  try {
    await input.transport.send(target.route, target.mac);
  } catch {
    throw new CommandError("network_error", "The desktop could not send the wake request.");
  }
  return { siteId: input.siteId, deviceId: input.deviceId, status: "sent", onlineConfirmed: false };
}

/** The magic packet is six FF bytes followed by sixteen copies of the target MAC. */
export function wakePacket(mac: string): Buffer {
  const hex = macHex(mac);
  if (!hex || hex === "000000000000" || (Number.parseInt(hex.slice(0, 2), 16) & 3) !== 0) {
    throw new Error("Invalid Wake-on-LAN address.");
  }
  const packet = Buffer.alloc(102, 0xff);
  const address = Buffer.from(hex, "hex");
  for (let offset = 6; offset < packet.length; offset += address.length) address.copy(packet, offset);
  return packet;
}

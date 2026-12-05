import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { EERO_ORIGIN } from "../core/eero/urls";
import type { DesktopWanLan } from "../core/wan/desktopBinding";
import { WAN_PROBE_LIMITS, type WanProbeEndpoint, type WanProbeResult } from "../core/wan/quality";

export type { DesktopWanLan };

export type DesktopWanTransport = {
  readLan(signal: AbortSignal): Promise<DesktopWanLan | null>;
  attempt(lan: DesktopWanLan, endpoint: Readonly<WanProbeEndpoint>, signal: AbortSignal): Promise<WanProbeResult>;
};

export const DESKTOP_WAN_TARGETS = Object.freeze([
  Object.freeze({ target: "gateway", targetId: "gateway-icmp" }),
  Object.freeze({ target: "external", targetId: "cloudflare-tcp-443" }),
  Object.freeze({ target: "external", targetId: "google-tcp-443" }),
  Object.freeze({ target: "dns", targetId: "quad9-example-com-a-tcp" }),
  Object.freeze({ target: "eero-cloud", targetId: "eero-cloud-tcp-443" }),
] as const satisfies readonly Readonly<WanProbeEndpoint>[]);

const unavailable = { outcome: "unavailable" } as const;
const noReply = { outcome: "no-reply" } as const;
const dnsAddress = "9.9.9.9";
const cloudHost = new URL(EERO_ORIGIN).hostname;
const routePath = "/sbin/route";
const pingPath = "/sbin/ping";
const ncPath = "/usr/bin/nc";
const readLimitMs = 900;
const outputLimit = 262_144;

type CommandResult = { code: number | null; stdout: Buffer; stderr: string };
type Command = (
  path: string, args: readonly string[], signal: AbortSignal, dnsFrame?: Buffer,
) => Promise<CommandResult | null>;

export type DesktopWanTransportDependencies = {
  platform?: NodeJS.Platform;
  interfaces?: typeof networkInterfaces;
  command?: Command;
};

export function runDesktopWanCommand(path: string, args: readonly string[], signal: AbortSignal, dnsFrame?: Buffer): Promise<CommandResult | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(path, args, {
      signal,
      killSignal: "SIGKILL",
      env: { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      stdio: [dnsFrame ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    const stop = () => child.kill("SIGKILL");
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.length > outputLimit) stop();
      if (dnsFrame && stdout.length >= 2 && stdout.length >= stdout.readUInt16BE(0) + 2) stop();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > outputLimit) stop();
    });
    child.stdin?.on("error", () => undefined);
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve(
      signal.aborted || stdout.length > outputLimit || stderr.length > outputLimit ? null : { code, stdout, stderr },
    ));
    if (dnsFrame) child.stdin?.end(dnsFrame);
  });
}

function scopedSignal(parent: AbortSignal, timeoutMs: number) {
  return AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
}

function ipNumber(ip: string): number {
  return ip.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function sameSubnet(first: string, second: string, prefix: number) {
  const subnetSize = 2 ** (32 - prefix);
  return Math.floor(ipNumber(first) / subnetSize) === Math.floor(ipNumber(second) / subnetSize);
}

function parseMac(mac: string): string | null {
  if (!/^(?:[\da-f]{1,2}:){5}[\da-f]{1,2}$/i.test(mac)) return null;
  const normalized = mac.toLowerCase().split(":").map((part) => part.padStart(2, "0")).join(":");
  return normalized === "00:00:00:00:00:00" || (parseInt(normalized.slice(0, 2), 16) & 1) ? null : normalized;
}

function readRoute(output: string) {
  const field = (key: string) => {
    const values = [...output.matchAll(new RegExp(`^\\s*${key}:\\s+(\\S+)\\s*$`, "gm"))];
    return values.length === 1 ? values[0]?.[1] : undefined;
  };
  const flags = /^\s*flags:\s+<([A-Z0-9_,]+)>\s*$/m.exec(output)?.[1]?.split(",");
  if (!flags?.includes("UP") || flags.includes("REJECT") || flags.includes("BLACKHOLE")) return null;
  return { interfaceName: field("interface"), gateway: field("gateway"), viaGateway: flags.includes("GATEWAY") };
}

function publicCloudAddress(address: string) {
  const reserved: readonly [string, number][] = [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
    ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
  ];
  return isIPv4(address) && !reserved.some(([network, prefix]) => sameSubnet(address, network, prefix));
}

function encodeDns(host: string) {
  const names = Buffer.from(host.split(".").flatMap((label) => [label.length, ...Buffer.from(label)]));
  const frame = Buffer.alloc(19 + names.length);
  frame.writeUInt16BE(frame.length - 2);
  frame.writeUInt16BE(randomInt(65_536), 2);
  frame.writeUInt16BE(0x0100, 4);
  frame.writeUInt16BE(1, 6);
  names.copy(frame, 14);
  frame.writeUInt16BE(1, frame.length - 4);
  frame.writeUInt16BE(1, frame.length - 2);
  return frame;
}

function answerAddresses(frame: Buffer, query: Buffer, host: string): string[] {
  if (frame.length < query.length || frame.length !== frame.readUInt16BE(0) + 2 ||
      frame.readUInt16BE(2) !== query.readUInt16BE(2) ||
      (frame.readUInt16BE(4) & 0xfa0f) !== 0x8000 || frame.readUInt16BE(6) !== 1 ||
      !frame.subarray(14, query.length).equals(query.subarray(14))) return [];
  function nameAt(start: number) {
    let offset = start;
    let end: number | undefined;
    const labels: string[] = [];
    for (let count = 0; count < 128 && offset < frame.length; count++) {
      const size = frame.readUInt8(offset++);
      if (size === 0) return { name: labels.join(".").toLowerCase(), end: end ?? offset };
      if ((size & 0xc0) === 0xc0 && offset < frame.length) {
        end ??= offset + 1;
        const pointer = 2 + ((size & 0x3f) * 256 + frame.readUInt8(offset));
        if (pointer >= offset - 1) return null;
        offset = pointer;
        continue;
      }
      if (size > 63 || offset + size > frame.length) return null;
      labels.push(frame.toString("ascii", offset, offset + size));
      offset += size;
    }
    return null;
  }
  const aliases = new Map<string, string>();
  const addresses: Array<{ name: string; address: string }> = [];
  let offset = query.length;
  const count = frame.readUInt16BE(8);
  for (let index = 0; index < count; index++) {
    const owner = nameAt(offset);
    if (!owner || owner.end + 10 > frame.length) return [];
    const type = frame.readUInt16BE(owner.end);
    const recordClass = frame.readUInt16BE(owner.end + 2);
    const size = frame.readUInt16BE(owner.end + 8);
    offset = owner.end + 10 + size;
    if (offset > frame.length) return [];
    if (recordClass !== 1) continue;
    if (type === 1 && size === 4) {
      addresses.push({ name: owner.name, address: [...frame.subarray(offset - 4, offset)].join(".") });
    }
    if (type === 5) {
      const alias = nameAt(offset - size);
      if (!alias || alias.end !== offset || aliases.has(owner.name)) return [];
      aliases.set(owner.name, alias.name);
    }
  }
  let name = host;
  for (let index = 0; index <= aliases.size; index++) {
    const next = aliases.get(name);
    if (!next) return addresses.filter((record) => record.name === name).map((record) => record.address);
    name = next;
  }
  return [];
}

export function createDesktopWanTransport(dependencies: DesktopWanTransportDependencies = {}): DesktopWanTransport {
  const platform = dependencies.platform ?? process.platform;
  const interfaces = dependencies.interfaces ?? networkInterfaces;
  const command = dependencies.command ?? runDesktopWanCommand;

  async function read(path: string, args: string[], signal: AbortSignal): Promise<string> {
    if (signal.aborted) return "";
    const result = await command(path, args, signal);
    return result?.code === 0 && !signal.aborted ? result.stdout.toString() : "";
  }

  async function route(address: string, signal: AbortSignal, interfaceName?: string) {
    const scope = interfaceName ? ["-ifscope", interfaceName] : [];
    return readRoute(await read(routePath, ["-n", "get", "-inet", ...scope, address], signal));
  }

  async function readLan(signal: AbortSignal): Promise<DesktopWanLan | null> {
    if (platform !== "darwin" || signal.aborted) return null;
    const budget = scopedSignal(signal, readLimitMs);
    const [defaultRoute, hardware, neighbors] = await Promise.all([
      route("default", budget),
      read("/usr/sbin/networksetup", ["-listallhardwareports"], budget),
      read("/usr/sbin/arp", ["-an"], budget),
    ]);
    const interfaceName = defaultRoute?.interfaceName;
    const gatewayIp = defaultRoute?.gateway;
    if (!defaultRoute?.viaGateway || !interfaceName || !/^en\d{1,3}$/.test(interfaceName) ||
        !gatewayIp || !isIPv4(gatewayIp)) return null;
    const hardwareNames = [...hardware.matchAll(/^Hardware Port: (?:Wi-Fi|[^\n]*Ethernet[^\n]*)\nDevice: (en\d{1,3})$/gm)]
      .map((entry) => entry[1]);
    if (hardwareNames.filter((name) => name === interfaceName).length !== 1) return null;
    const local = Object.entries(interfaces()).flatMap(([name, addresses]) => (addresses ?? []).flatMap((address) => {
      const prefix = Number(address.cidr?.split("/")[1]);
      if (address.family !== "IPv4" || address.internal || !isIPv4(address.address) ||
          !Number.isInteger(prefix) || prefix < 1 || prefix > 31 ||
          !sameSubnet(address.address, gatewayIp, prefix)) return [];
      return [{ name, address: address.address, prefix }];
    }));
    const [source] = local;
    if (local.length !== 1 || source?.name !== interfaceName || source.address === gatewayIp) return null;
    const entries = [...neighbors.matchAll(/^.*?\(([^)]+)\) at (\S+) on (\S+).*\[ethernet\]\s*$/gm)]
      .filter((entry) => entry[1] === gatewayIp);
    const [neighbor] = entries;
    const gatewayMac = entries.length === 1 && neighbor?.[3] === interfaceName ? parseMac(neighbor[2] ?? "") : null;
    if (!gatewayMac) return null;
    const [gateway, scopedGateway] = await Promise.all([route(gatewayIp, budget), route(gatewayIp, budget, interfaceName)]);
    const direct = [gateway, scopedGateway].every((entry) =>
      entry?.interfaceName === interfaceName && !entry.viaGateway &&
      (!entry.gateway || /^link#\d+$/.test(entry.gateway) || parseMac(entry.gateway) === gatewayMac),
    );
    return direct && !budget.aborted ? {
      interfaceName, sourceIp: source.address, gatewayIp, gatewayMac, prefixLength: source.prefix,
    } : null;
  }

  async function matchesLan(lan: DesktopWanLan, signal: AbortSignal) {
    const current = await readLan(signal);
    return current && current.interfaceName === lan.interfaceName && current.sourceIp === lan.sourceIp &&
      current.gatewayIp === lan.gatewayIp && current.gatewayMac === lan.gatewayMac && current.prefixLength === lan.prefixLength;
  }

  async function scopedPublicRoute(lan: DesktopWanLan, address: string, signal: AbortSignal) {
    if (sameSubnet(address, lan.sourceIp, lan.prefixLength)) return false;
    const routes = await Promise.all([route(address, signal), route(address, signal, lan.interfaceName)]);
    return !signal.aborted && routes.every((entry) =>
      entry?.interfaceName === lan.interfaceName && entry.viaGateway && entry.gateway === lan.gatewayIp,
    );
  }

  function ncFlags(lan: DesktopWanLan) {
    return ["-4", "-n", "-b", lan.interfaceName, "-s", lan.sourceIp, "-G", "1", "-w", "1"];
  }

  async function resolve(lan: DesktopWanLan, host: string, signal: AbortSignal) {
    if (!await scopedPublicRoute(lan, dnsAddress, signal) || signal.aborted) return { result: unavailable, addresses: [] };
    const query = encodeDns(host);
    const started = performance.now();
    const response = await command(ncPath, [...ncFlags(lan), dnsAddress, "53"], signal, query);
    const latencyMs = performance.now() - started;
    if (!response || signal.aborted || !await scopedPublicRoute(lan, dnsAddress, signal)) {
      return { result: unavailable, addresses: [] };
    }
    const addresses = answerAddresses(response.stdout, query, host);
    return {
      result: addresses.length ? { outcome: "reply" as const, latencyMs }
        : /\bOperation timed out\b/i.test(response.stderr) ? noReply : unavailable,
      addresses,
    };
  }

  async function attempt(lan: DesktopWanLan, endpoint: Readonly<WanProbeEndpoint>, parent: AbortSignal): Promise<WanProbeResult> {
    const target = DESKTOP_WAN_TARGETS.findIndex((entry) => entry.target === endpoint.target && entry.targetId === endpoint.targetId);
    if (target === -1 || parent.aborted) return unavailable;
    const signal = scopedSignal(parent, WAN_PROBE_LIMITS.attemptTimeoutMs - 50);
    try {
      if (!await matchesLan(lan, signal) || signal.aborted) return unavailable;
      if (target === 3) {
        const { result } = await resolve(lan, "example.com", signal);
        return await matchesLan(lan, signal) && !signal.aborted ? result : unavailable;
      }
      let address = target === 0 ? lan.gatewayIp : target === 1 ? "1.1.1.1" : "8.8.8.8";
      if (target === 4) {
        const { addresses } = await resolve(lan, cloudHost, signal);
        if (signal.aborted || !await matchesLan(lan, signal)) return unavailable;
        const resolved = addresses[0];
        if (!resolved) return { outcome: "unavailable", limitation: "cloud-dns-unavailable" };
        if (!addresses.every(publicCloudAddress)) return unavailable;
        address = resolved;
      }
      if (target !== 0 && !await scopedPublicRoute(lan, address, signal)) return unavailable;
      if (signal.aborted) return unavailable;
      const started = performance.now();
      const output = target === 0
        ? await command(pingPath, ["-n", "-b", lan.interfaceName, "-S", lan.sourceIp, "-c", "1", "-W", "600", "-t", "1", address], signal)
        : await command(ncPath, [...ncFlags(lan), "-z", address, "443"], signal);
      const latencyMs = performance.now() - started;
      if (!output || signal.aborted || !await matchesLan(lan, signal) ||
          (target !== 0 && !await scopedPublicRoute(lan, address, signal))) return unavailable;
      if (output.code === 0) {
        if (target !== 0) return { outcome: "reply", latencyMs };
        const rtt = /\btime[=<]([\d.]+) ms\b/.exec(output.stdout.toString());
        const measured = rtt ? Number(rtt[1]) : NaN;
        return Number.isFinite(measured) ? { outcome: "reply", latencyMs: measured } : unavailable;
      }
      if (target === 0 && /\b1 packets transmitted, 0 packets received\b/.test(output.stdout.toString()) && !output.stderr.trim()) {
        return noReply;
      }
      return target !== 0 && /\bOperation timed out\b/i.test(output.stderr) ? noReply : unavailable;
    } catch {
      return unavailable;
    }
  }

  return {
    async readLan(signal) {
      try {
        return await readLan(signal);
      } catch {
        return null;
      }
    },
    attempt,
  };
}

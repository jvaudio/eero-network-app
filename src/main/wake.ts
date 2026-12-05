import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

import { selectWakeInterface, wakePacket, type WakeInterface, type WakeRoute, type WakeTransport } from "../core/wake";
import { WINDOWS_ROUTE_TIMEOUT_MS, windowsBroadcastProof, windowsRouteCommand, type WindowsBroadcastProof } from "./wake-windows";

const executeFile = promisify(execFile);
const WAKE_PORT = 9;
const TIMEOUT_MS = 1500;

function ipv4Interfaces(): WakeInterface[] {
  return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? []).filter((entry) => entry.family === "IPv4").map((entry) => ({
      name,
      sourceIp: entry.address,
      netmask: entry.netmask,
      internal: entry.internal,
      mac: entry.mac,
    })),
  );
}

export function matchesBroadcastRoute(platform: NodeJS.Platform, output: string, route: WakeRoute): boolean {
  if (platform === "win32") return windowsBroadcastProof(output, route) !== null;
  if (platform === "darwin") {
    const entries = output.split("\n").flatMap((line) => {
      const match = /^\s*(interface|flags|destination):\s*(\S+)\s*$/.exec(line);
      return match?.[1] && match[2] ? [[match[1], match[2]] as const] : [];
    });
    if (entries.length !== 3) return false;
    const fields = new Map(entries);
    const flags = fields.get("flags")?.replace(/[<>]/g, "").split(",") ?? [];
    return fields.get("interface") === route.interfaceName && fields.get("destination") === route.broadcastIp &&
      flags.includes("UP") && flags.includes("BROADCAST") &&
      !["GATEWAY", "REJECT", "BLACKHOLE", "TUNNEL"].some((flag) => flags.includes(flag));
  }
  if (platform === "linux") {
    try {
      const rows: unknown = JSON.parse(output);
      if (!Array.isArray(rows) || rows.length !== 1) return false;
      const entry = rows[0];
      return entry?.type === "broadcast" && entry.dst === route.broadcastIp &&
        entry.dev === route.interfaceName && entry.from === route.sourceIp &&
        entry.gateway === undefined && entry.via === undefined && entry.multipath === undefined &&
        !entry.flags?.includes("linkdown");
    } catch {
      return false;
    }
  }
  return false;
}

async function readRoute(platform: NodeJS.Platform, route: WakeRoute): Promise<string> {
  if (platform === "win32") {
    const command = windowsRouteCommand(route, process.env);
    if (!command) return "";
    const { stdout } = await executeFile(command.file, command.args, command.options);
    return stdout;
  }
  if (platform === "darwin") {
    const { stdout } = await executeFile("/sbin/route", ["-n", "get", "-inet", route.broadcastIp], { timeout: TIMEOUT_MS });
    return stdout;
  }
  if (platform === "linux") {
    for (const path of ["/usr/sbin/ip", "/sbin/ip", "/usr/bin/ip", "/bin/ip"]) {
      try {
        const { stdout } = await executeFile(
          path, ["-j", "-4", "route", "get", route.broadcastIp, "from", route.sourceIp], { timeout: TIMEOUT_MS },
        );
        return stdout;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return "";
}

type BroadcastProof = true | WindowsBroadcastProof;

async function readBroadcastProof(platform: NodeJS.Platform, route: WakeRoute): Promise<BroadcastProof | null> {
  try {
    const evidence = await readRoute(platform, route);
    if (platform === "win32") return windowsBroadcastProof(evidence, route);
    return matchesBroadcastRoute(platform, evidence, route) ? true : null;
  } catch {
    return null;
  }
}

function sameBroadcastPath(original: BroadcastProof, current: BroadcastProof | null): boolean {
  if (original === true) return current === true;
  return current !== null && current !== true &&
    current.interfaceIndex === original.interfaceIndex && current.prefix === original.prefix;
}

function sendWakePacket(platform: NodeJS.Platform, route: WakeRoute, proof: BroadcastProof, packet: Buffer): Promise<void> {
  const routeTimeout = platform === "win32" ? WINDOWS_ROUTE_TIMEOUT_MS : TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    let finished = false;
    const timeout = setTimeout(() => finish(new Error("Wake request timed out.")), routeTimeout + TIMEOUT_MS);

    function finish(error?: Error | null) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch (closeError) {
        error ??= closeError instanceof Error ? closeError : new Error("Wake socket could not close.");
      }
      if (error) reject(error);
      else resolve();
    }

    socket.on("error", finish);
    socket.bind(0, route.sourceIp, () => {
      void readBroadcastProof(platform, route).then((verified) => {
        if (finished) return;
        if (!sameBroadcastPath(proof, verified)) {
          finish(new Error("The verified route changed."));
          return;
        }
        try {
          socket.setBroadcast(true);
          socket.send(packet, WAKE_PORT, route.broadcastIp, finish);
        } catch {
          finish(new Error("Wake request failed."));
        }
      });
    });
  });
}

export function createDesktopWakeTransport(platform: NodeJS.Platform = process.platform): WakeTransport {
  // Interface index is Windows-native proof and stays within the desktop host.
  const routeProofs = new WeakMap<WakeRoute, BroadcastProof>();
  return {
    async resolveRoute(input) {
      if (platform !== "darwin" && platform !== "linux" && platform !== "win32") return null;
      try {
        const route = selectWakeInterface(input, ipv4Interfaces());
        if (!route) return null;
        const proof = await readBroadcastProof(platform, route);
        if (proof === null) return null;
        // Reconcile PowerShell's prefix with the same subnet used for the site
        // inventory check. Some prefixes share a broadcast address.
        if (proof !== true && proof.prefix !== Number(input.lan.subnet?.split("/")[1])) return null;
        routeProofs.set(route, proof);
        return route;
      } catch {
        return null;
      }
    },
    async send(route, mac) {
      const proof = routeProofs.get(route);
      if (proof === undefined) throw new Error("The wake route could not be verified.");
      await sendWakePacket(platform, route, proof, wakePacket(mac));
    },
  };
}

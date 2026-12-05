import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

import { selectWakeInterface, wakePacket, type WakeInterface, type WakeRoute, type WakeTransport } from "../core/wake";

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

async function readRoute(route: WakeRoute): Promise<string> {
  if (process.platform === "darwin") {
    const { stdout } = await executeFile("/sbin/route", ["-n", "get", "-inet", route.broadcastIp], { timeout: TIMEOUT_MS });
    return stdout;
  }
  if (process.platform === "linux") {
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

async function hasBroadcastRoute(route: WakeRoute): Promise<boolean> {
  try {
    return matchesBroadcastRoute(process.platform, await readRoute(route), route);
  } catch {
    return false;
  }
}

function sendWakePacket(route: WakeRoute, packet: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    let finished = false;
    const timeout = setTimeout(() => finish(new Error("Wake request timed out.")), TIMEOUT_MS * 2);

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
      void hasBroadcastRoute(route).then((routeMatches) => {
        if (finished) return;
        if (!routeMatches) {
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

export function createDesktopWakeTransport(): WakeTransport {
  return {
    async resolveRoute(input) {
      if (process.platform !== "darwin" && process.platform !== "linux") return null;
      try {
        const route = selectWakeInterface(input, ipv4Interfaces());
        return route && await hasBroadcastRoute(route) ? route : null;
      } catch {
        return null;
      }
    },
    async send(route, mac) {
      await sendWakePacket(route, wakePacket(mac));
    },
  };
}

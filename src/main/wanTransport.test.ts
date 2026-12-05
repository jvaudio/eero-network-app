import { once } from "node:events";
import { createServer } from "node:net";
import type { networkInterfaces } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { encodeWanMonitoringObservation, readWanMonitoringHistory, WAN_PROBE_VIEWPOINT_PREFERENCE } from "../core/wan/monitoring";
import { createWanProbeSampler } from "../core/wan/quality";
import { buildWanEvidenceReport } from "../core/wan/report";
import {
  createDesktopWanTransport, DESKTOP_WAN_TARGETS, runDesktopWanCommand,
  type DesktopWanLan, type DesktopWanTransportDependencies,
} from "./wanTransport";

const lan: DesktopWanLan = {
  interfaceName: "en0", sourceIp: "192.168.4.20", gatewayIp: "192.168.4.1",
  gatewayMac: "a4:0f:25:2b:a2:14", prefixLength: 24,
};
const interfaces: ReturnType<typeof networkInterfaces> = {
  en0: [{
    address: lan.sourceIp, netmask: "255.255.255.0", family: "IPv4", mac: "a4:fc:14:13:70:75",
    internal: false, cidr: `${lan.sourceIp}/24`,
  }],
};
const neighbor = "? (192.168.4.1) at A4:f:25:2b:a2:14 on en0 ifscope [ethernet]";
const commandResult = (stdout: string | Buffer = "", stderr = "", code: number | null = 0) =>
  ({ stdout: Buffer.from(stdout), stderr, code });
type Command = NonNullable<DesktopWanTransportDependencies["command"]>;
type CommandArgs = Parameters<Command>;

function routeOutput(gateway: boolean, interfaceName = "en0") {
  return `   gateway: ${gateway ? lan.gatewayIp : "link#5"}\n interface: ${interfaceName}\n flags: <UP,${gateway ? "GATEWAY," : ""}STATIC>\n`;
}

function dnsAnswer(query: Buffer, address = [93, 184, 215, 14]) {
  const response = Buffer.concat([query, Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, ...address])]);
  response.writeUInt16BE(response.length - 2);
  response.writeUInt16BE(0x8180, 4);
  response.writeUInt16BE(1, 8);
  return response;
}

function fixture(overrides: {
  command?: (...args: CommandArgs) => ReturnType<Command> | undefined;
  neighbors?: string;
  interfaces?: typeof interfaces;
  platform?: NodeJS.Platform;
} = {}) {
  const command = vi.fn<Command>(async (path, args, signal, dns) => {
    const result = overrides.command?.(path, args, signal, dns);
    if (result) return result;
    if (path.endsWith("/networksetup")) return commandResult("Hardware Port: Wi-Fi\nDevice: en0\n");
    if (path.endsWith("/arp")) return commandResult(overrides.neighbors ?? neighbor);
    if (path.endsWith("/route")) return commandResult(routeOutput(args.at(-1) !== lan.gatewayIp));
    if (path.endsWith("/ping")) return commandResult("64 bytes from 192.168.4.1: icmp_seq=0 ttl=64 time=0.123 ms");
    if (dns) return commandResult(dnsAnswer(dns));
    return commandResult();
  });
  return {
    command,
    transport: createDesktopWanTransport({
      platform: overrides.platform ?? "darwin", interfaces: () => overrides.interfaces ?? interfaces, command,
    }),
  };
}

const signal = () => new AbortController().signal;
const activeCommands = (calls: CommandArgs[]) => calls.filter(([path]) => /\/(?:nc|ping)$/.test(path));

describe("desktop WAN route proof", () => {
  it("accepts one physical LAN with an on-link gateway and normalizes its MAC", async () => {
    const { transport, command } = fixture();
    expect(await transport.readLan(signal())).toEqual(lan);
    expect(command.mock.calls.map(([, args]) => args)).toContainEqual(["-n", "get", "-inet", "-ifscope", "en0", lan.gatewayIp]);
    expect(activeCommands(command.mock.calls)).toEqual([]);
  });

  it("fails closed with duplicate, missing or invalid neighbor evidence, other OS, or ambiguous source", async () => {
    for (const overrides of [
      { neighbors: `${neighbor}\n${neighbor.replace("en0", "en1")}` },
      { neighbors: neighbor.replace("A4:f:25:2b:a2:14", "01:00:00:00:00:00") },
      { neighbors: "" },
      { platform: "linux" as const },
      { interfaces: { ...interfaces, en1: interfaces.en0 } },
    ]) {
      const { transport, command } = fixture(overrides);
      expect(await transport.readLan(signal())).toBeNull();
      expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[0], signal())).toEqual({ outcome: "unavailable" });
      expect(activeCommands(command.mock.calls)).toEqual([]);
    }
  });

  it("rejects changed binding and destination routes through a VPN or different gateway", async () => {
    for (const addressRoute of [
      routeOutput(true, "utun4"), routeOutput(true).replace(lan.gatewayIp, "192.168.4.2"), routeOutput(false),
    ]) {
      const { transport, command } = fixture({
        command: (path, args) => path.endsWith("/route") && args.at(-1) === "1.1.1.1" && args.includes("-ifscope")
          ? Promise.resolve(commandResult(addressRoute)) : undefined,
      });
      expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[1], signal())).toEqual({ outcome: "unavailable" });
      expect(await transport.attempt({ ...lan, gatewayMac: "aa:aa:aa:aa:aa:aa" }, DESKTOP_WAN_TARGETS[0], signal()))
        .toEqual({ outcome: "unavailable" });
      expect(activeCommands(command.mock.calls)).toEqual([]);
    }
  });

  it("discards an otherwise successful sample if the LAN changes during its probe", async () => {
    let changed = false;
    const { transport } = fixture({
      command: (path) => {
        if (path.endsWith("/ping")) {
          changed = true;
          return Promise.resolve(commandResult("time=0.2 ms"));
        }
        if (path.endsWith("/arp") && changed) return Promise.resolve(commandResult());
      },
    });
    expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[0], signal())).toEqual({ outcome: "unavailable" });
  });
});

describe("desktop WAN probe contract", () => {
  it("binds interface and source for every fixed role, with TCP connects carrying no data", async () => {
    const { transport, command } = fixture();
    for (const endpoint of DESKTOP_WAN_TARGETS) {
      expect(await transport.attempt(lan, endpoint, signal())).toMatchObject({ outcome: "reply", latencyMs: expect.any(Number) });
    }
    const active = activeCommands(command.mock.calls);
    expect(active.map(([, args]) => args.slice(-2))).toEqual([
      ["1", lan.gatewayIp], ["1.1.1.1", "443"], ["8.8.8.8", "443"],
      ["9.9.9.9", "53"], ["9.9.9.9", "53"], ["93.184.215.14", "443"],
    ]);
    for (const [, args] of active) expect(args).toEqual(expect.arrayContaining(["-b", "en0", lan.sourceIp]));
    expect(active[3]?.[3]?.subarray(14, -5).toString("ascii")).toBe("\x07example\x03com");
    expect(active[4]?.[3]?.subarray(14, -5).toString("ascii")).toBe("\x08api-user\x04e2ro\x03com");
    for (const [, args, , input] of active.filter(([path]) => path.endsWith("/nc")).filter(([, args]) => args.at(-1) === "443")) {
      expect(args).toContain("-z");
      expect(input).toBeUndefined();
    }
    expect(await transport.attempt(lan, { target: "external", targetId: "127.0.0.1" }, signal())).toEqual({ outcome: "unavailable" });
    expect(activeCommands(command.mock.calls)).toHaveLength(active.length);
  });

  it("rejects a wrong DNS transaction and a private cloud answer before the cloud connect", async () => {
    for (const wrongTransaction of [true, false]) {
      const { transport, command } = fixture({
        command: (_path, _args, _signal, query) => {
          if (!query) return;
          const response = dnsAnswer(query, [192, 168, 4, 30]);
          if (wrongTransaction) response[2] = response.readUInt8(2) ^ 1;
          return Promise.resolve(commandResult(response));
        },
      });
      expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[4], signal())).toEqual(wrongTransaction
        ? { outcome: "unavailable", limitation: "cloud-dns-unavailable" } : { outcome: "unavailable" });
      expect(activeCommands(command.mock.calls)).toHaveLength(1);
    }
  });

  it("preserves external replies and reports the shared DNS dependency without declaring a cloud outage", async () => {
    const { command, transport } = fixture({
      command: (_path, _args, _signal, query) => query
        ? Promise.resolve(commandResult("", "nc: Operation timed out", 1)) : undefined,
    });
    const networkId = "fixture-site";
    const viewpoint = "fixture-host";
    const observedAt = 60_000;
    const sampler = createWanProbeSampler({ networkId, origin: "desktop-local", targets: DESKTOP_WAN_TARGETS },
      (endpoint, abort) => transport.attempt(lan, endpoint, abort));
    const sample = (await sampler(observedAt))!;
    expect(sample.state).toBe("insufficient-data");
    expect(sample.targets.find((row) => row.target === "dns")).toMatchObject({ attempted: 3, received: 0 });
    expect(sample.targets.find((row) => row.target === "eero-cloud")).toMatchObject({
      attempted: 0, received: 0, limitation: "cloud-dns-unavailable",
    });
    expect(activeCommands(command.mock.calls).filter(([, args]) => args.at(-1) === "443")).toHaveLength(6);
    const report = buildWanEvidenceReport(readWanMonitoringHistory({
      preferences: { [WAN_PROBE_VIEWPOINT_PREFERENCE]: viewpoint },
      observations: [encodeWanMonitoringObservation(sample, { kind: "host", viewpoint }, observedAt)],
    }, { networkId, from: observedAt, to: observedAt + 1, maxSampleGapMs: 90_000, correlationWindowMs: 0 }, "host"));
    expect(report.gaps.map(({ reason }) => reason)).toEqual(["cloud-dns-unavailable"]);
    expect(report.incidents).toEqual([]);
    expect(report.targetSummaries.find(({ target }) => target === "external")).toMatchObject({ attempted: 6, received: 6 });
    expect(report.targetSummaries.find(({ target }) => target === "eero-cloud")?.lossPercent).toBeNull();
  });

  it("marks confirmed loss and timeouts as no reply and a transport failure as unavailable", async () => {
    const { transport } = fixture({
      command: (path, args) => {
        if (path.endsWith("/ping")) return Promise.resolve(commandResult("1 packets transmitted, 0 packets received", "", 2));
        if (path.endsWith("/nc") && args.includes("1.1.1.1")) return Promise.resolve(commandResult("", "nc: Operation timed out", 1));
        if (path.endsWith("/nc") && args.includes("8.8.8.8")) return Promise.resolve(commandResult("", "nc: Network is down", 1));
      },
    });
    expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[0], signal())).toEqual({ outcome: "no-reply" });
    expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[1], signal())).toEqual({ outcome: "no-reply" });
    expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[2], signal())).toEqual({ outcome: "unavailable" });
  });

  it("stops before sending if cancelled during route checks", async () => {
    const controller = new AbortController();
    const { transport, command } = fixture({
      command: (path, args) => {
        if (path.endsWith("/route") && args.at(-1) === "1.1.1.1") controller.abort();
      },
    });
    expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[1], controller.signal)).toEqual({ outcome: "unavailable" });
    expect(activeCommands(command.mock.calls)).toEqual([]);
  });

  it("bounds in-flight work using the attempt signal", async () => {
    const { transport } = fixture({
      command: (path, _args, attemptSignal) => {
        if (path.endsWith("/ping")) return new Promise((resolve) => {
          attemptSignal.addEventListener("abort", () => resolve(null), { once: true });
        });
      },
    });
    const started = performance.now();
    expect(await transport.attempt(lan, DESKTOP_WAN_TARGETS[0], signal())).toEqual({ outcome: "unavailable" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe.skipIf(process.platform !== "darwin" || process.env.WAN_TEST_LOOPBACK !== "1")("macOS command runner on loopback", () => {
  it("supports a one-shot interface/source bound ICMP echo", async () => {
    const output = await runDesktopWanCommand(
      "/sbin/ping", ["-n", "-b", "lo0", "-S", "127.0.0.1", "-c", "1", "-W", "600", "-t", "1", "127.0.0.1"],
      AbortSignal.timeout(1_500),
    );
    expect(output?.code).toBe(0);
    expect(output?.stdout.toString()).toMatch(/1 packets transmitted, 1 packets received/);
  });

  it("supports an interface/source bound zero-I/O connection and framed DNS data", async () => {
    const server = createServer((socket) => socket.on("data", (query) => socket.end(dnsAnswer(Buffer.from(query)))));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected an IPv4 listener");
    const args = ["-4", "-n", "-b", "lo0", "-s", "127.0.0.1", "-G", "1", "-w", "1"];
    const query = Buffer.from("001dabcd01000001000000000000076578616d706c6503636f6d0000010001", "hex");
    try {
      const open = await runDesktopWanCommand("/usr/bin/nc", [...args, "-z", "127.0.0.1", String(address.port)], AbortSignal.timeout(1_500));
      expect(open?.code).toBe(0);
      const dns = await runDesktopWanCommand("/usr/bin/nc", [...args, "127.0.0.1", String(address.port)], AbortSignal.timeout(1_500), query);
      expect(dns?.stdout).toEqual(dnsAnswer(query));
    } finally {
      server.close();
    }
  });
});

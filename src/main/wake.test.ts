import { describe, expect, it, vi } from "vitest";

import { wakeDevice, wakePacket } from "../core/wake";
import { createDesktopWakeTransport, matchesBroadcastRoute } from "./wake";

const route = { interfaceName: "en0", sourceIp: "192.0.2.10", broadcastIp: "192.0.2.255" };
const darwinRoute = [
  "route to: 192.0.2.255",
  "destination: 192.0.2.255",
  "gateway: ff:ff:ff:ff:ff:ff",
  "interface: en0",
  "flags: <UP,HOST,DONE,LLINFO,BROADCAST>",
].join("\n");
const linuxRoute = { type: "broadcast", dst: "192.0.2.255", dev: "en0", from: "192.0.2.10", flags: [] };

describe("desktop route verification", () => {
  it("requires a macOS directed broadcast on the selected interface", () => {
    expect(matchesBroadcastRoute("darwin", darwinRoute, route)).toBe(true);
    expect(matchesBroadcastRoute("darwin", darwinRoute.replace("interface: en0", "interface: en1"), route)).toBe(false);
    expect(matchesBroadcastRoute("darwin", darwinRoute.replace("HOST", "GATEWAY"), route)).toBe(false);
    expect(matchesBroadcastRoute("darwin", darwinRoute.replace(",BROADCAST", ""), route)).toBe(false);
  });

  it.each([
    { gateway: "192.0.2.1" }, { dev: "tun0" }, { from: "192.0.2.15" },
    { type: "unicast" }, { flags: ["linkdown"] }, { multipath: [] },
  ])("rejects ambiguous or indirect Linux route evidence %j", (patch) => {
    expect(matchesBroadcastRoute("linux", JSON.stringify([{ ...linuxRoute, ...patch }]), route)).toBe(false);
  });

  it("requires an exact Linux route and rejects multiple results and unimplemented platforms", () => {
    const output = JSON.stringify([linuxRoute]);
    expect(matchesBroadcastRoute("linux", output, route)).toBe(true);
    expect(matchesBroadcastRoute("linux", JSON.stringify([linuxRoute, linuxRoute]), route)).toBe(false);
    expect(matchesBroadcastRoute("linux", "invalid", route)).toBe(false);
    expect(matchesBroadcastRoute("win32", output, route)).toBe(false);
  });
});

const stubs = vi.hoisted(() => ({
  route: vi.fn(),
  createSocket: vi.fn(),
  interfaces: vi.fn(),
}));

vi.mock("node:child_process", () => ({ execFile: stubs.route }));
vi.mock("node:dgram", () => ({ createSocket: stubs.createSocket }));
vi.mock("node:os", () => ({ networkInterfaces: stubs.interfaces }));

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("Wake socket", () => {
  const osRoute = process.platform === "darwin" ? darwinRoute : JSON.stringify([linuxRoute]);
  const devices = [
    {
      id: "sender", name: "Synthetic sender", mac: "02:00:00:00:00:01", privateMac: true,
      ipv4: route.sourceIp, connected: true, ssid: "main" as const, band: "5" as const, blocked: false, paused: false,
    },
    {
      id: "target", name: "Synthetic target", mac: "00:23:45:67:89:AB", privateMac: false,
      ipv4: "192.0.2.50", connected: false, ssid: "main" as const,
      band: null, lastKnownBand: "wired" as const, blocked: false, paused: false,
    },
  ];

  function mockDesktop(outputs: string[]) {
    stubs.route.mockReset().mockImplementation((
      _file: string, _args: string[], _options: object, callback: (error: null, output: { stdout: string }) => void,
    ) => callback(null, { stdout: outputs.shift() ?? "" }));
    stubs.interfaces.mockReturnValue({
      en0: [{ family: "IPv4", address: route.sourceIp, netmask: "255.255.255.0", internal: false, mac: devices[0]?.mac }],
    });
    const socket = {
      on: vi.fn(),
      bind: vi.fn((_port: number, _address: string, listener: () => void) => listener()),
      setBroadcast: vi.fn(),
      send: vi.fn((_packet: Buffer, _port: number, _address: string, callback: (error: null) => void) => callback(null)),
      close: vi.fn(),
    };
    stubs.createSocket.mockReset().mockReturnValue(socket);
    return socket;
  }

  const input = {
    lan: { subnet: "192.0.2.0/24", gatewayIp: "192.0.2.1" }, devices,
    siteId: "site", deviceId: "target", confirmed: true,
  };

  it("binds the verified source, submits one directed packet to port 9, and closes the socket", async () => {
    const socket = mockDesktop([osRoute, osRoute]);
    const transport = createDesktopWakeTransport();
    await expect(wakeDevice({ ...input, transport })).resolves.toMatchObject({ status: "sent", onlineConfirmed: false });
    expect(stubs.createSocket.mock.calls).toEqual([["udp4"]]);
    expect(socket.bind).toHaveBeenCalledWith(0, route.sourceIp, expect.any(Function));
    expect(socket.setBroadcast.mock.calls).toEqual([[true]]);
    expect(socket.send.mock.calls).toEqual([[wakePacket(devices[1]!.mac), 9, route.broadcastIp, expect.any(Function)]]);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("closes without sending when the route changes after binding", async () => {
    const socket = mockDesktop([osRoute, osRoute.replace("en0", "en1")]);
    const transport = createDesktopWakeTransport();
    await expect(wakeDevice({ ...input, transport })).rejects.toMatchObject({ code: "network_error" });
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
  });
});

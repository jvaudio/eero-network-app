import { afterEach, describe, expect, it, vi } from "vitest";

import { wakeDevice, wakePacket } from "../core/wake";
import { createDesktopWakeTransport, matchesBroadcastRoute } from "./wake";
import { windowsRouteCommand } from "./wake-windows";

const route = { interfaceName: "en0", sourceIp: "192.0.2.130", broadcastIp: "192.0.2.255" };
const darwinRoute = [
  "route to: 192.0.2.255",
  "destination: 192.0.2.255",
  "gateway: ff:ff:ff:ff:ff:ff",
  "interface: en0",
  "flags: <UP,HOST,DONE,LLINFO,BROADCAST>",
].join("\n");
const windowsNic = { index: 7, alias: route.interfaceName, family: "IPv4" };
const windowsRoute = { ...windowsNic, destination: `${route.broadcastIp}/32`, nextHop: "0.0.0.0" };
const windowsAddress = { ...windowsNic, ip: route.sourceIp, prefix: 24, state: "Preferred", skipAsSource: false };
const windowsEvidence = {
  routes: [windowsRoute],
  bestRoutes: [windowsRoute],
  addresses: [windowsAddress],
  bestAddresses: [windowsAddress],
  interfaces: [{ ...windowsNic, state: "Connected", weakHostSend: "Disabled" }],
};
const windowsOutput = JSON.stringify(windowsEvidence);

const linuxRoute = { type: "broadcast", dst: "192.0.2.255", dev: "en0", from: route.sourceIp, flags: [] };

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

  it("requires an exact Linux route and rejects multiple results and invalid JSON", () => {
    const output = JSON.stringify([linuxRoute]);
    expect(matchesBroadcastRoute("linux", output, route)).toBe(true);
    expect(matchesBroadcastRoute("linux", JSON.stringify([linuxRoute, linuxRoute]), route)).toBe(false);
    expect(matchesBroadcastRoute("linux", "invalid", route)).toBe(false);
    expect(matchesBroadcastRoute("win32", output, route)).toBe(false);
    expect(matchesBroadcastRoute("freebsd", output, route)).toBe(false);
  });

  it("requires an exact Windows on-link broadcast and matching preferred source", () => {
    expect(matchesBroadcastRoute("win32", windowsOutput, route)).toBe(true);
    expect(matchesBroadcastRoute("win32", "", route)).toBe(false);
    expect(matchesBroadcastRoute("win32", "invalid", route)).toBe(false);
  });

  it.each([
    { routes: [] },
    { routes: [windowsRoute, { ...windowsRoute, index: 8 }] },
    { routes: [{ ...windowsRoute, nextHop: "192.0.2.1" }] },
    { bestRoutes: [{ ...windowsRoute, index: 8 }] },
    { bestRoutes: [{ ...windowsRoute, destination: "192.0.2.0/24" }] },
    { bestRoutes: [{ ...windowsRoute, alias: "VPN" }] },
    { bestAddresses: [{ ...windowsAddress, ip: "192.0.2.11" }] },
    { bestAddresses: [{ ...windowsAddress, family: "IPv6" }] },
    { bestAddresses: [{ ...windowsAddress, skipAsSource: true }] },
    { addresses: [windowsAddress, { ...windowsAddress, index: 8 }] },
    { addresses: [{ ...windowsAddress, state: "Tentative" }] },
    { addresses: [{ ...windowsAddress, prefix: 26 }], bestAddresses: [{ ...windowsAddress, prefix: 26 }] },
    { interfaces: [{ ...windowsEvidence.interfaces[0], state: "Disconnected" }] },
    { interfaces: [{ ...windowsEvidence.interfaces[0], weakHostSend: "Enabled" }] },
    { interfaces: [windowsNic] },
  ])("rejects ambiguous, indirect, or unsuitable Windows route evidence %j", (patch) => {
    expect(matchesBroadcastRoute("win32", JSON.stringify({ ...windowsEvidence, ...patch }), route)).toBe(false);
  });

  it("uses only trusted system PowerShell with a fixed command and validated addresses", () => {
    const systemRoot = String.raw`D:\Windows`;
    const command = windowsRouteCommand(route, { SystemRoot: systemRoot, PATH: "untrusted" });
    expect(command).toMatchObject({
      file: String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", expect.any(String)],
      options: {
        env: { SystemRoot: systemRoot, EERO_WAKE_SOURCE: route.sourceIp, EERO_WAKE_BROADCAST: route.broadcastIp },
        windowsHide: true,
      },
    });
    const other = windowsRouteCommand({ ...route, sourceIp: "192.0.2.20" }, { SystemRoot: systemRoot, PROCESSOR_ARCHITEW6432: "AMD64" });
    expect(other?.file).toContain("Sysnative");
    expect(other?.args).toEqual(command?.args);
    expect(windowsRouteCommand({ ...route, broadcastIp: "192.0.2.255;Get-Date" }, { SystemRoot: systemRoot })).toBeNull();
    expect(windowsRouteCommand(route, { SystemRoot: "Windows" })).toBeNull();
    expect(windowsRouteCommand({ ...route, sourceIp: "0.0.0.0" }, { SystemRoot: systemRoot })).toBeNull();
    expect(windowsRouteCommand({ ...route, sourceIp: "127.0.0.1" }, { SystemRoot: systemRoot })).toBeNull();
    expect(windowsRouteCommand({ ...route, broadcastIp: "255.255.255.255" }, { SystemRoot: systemRoot })).toBeNull();
    expect(windowsRouteCommand(route, {})).toBeNull();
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

describe.each([
  { platform: "darwin" as const, osRoute: darwinRoute },
  { platform: "linux" as const, osRoute: JSON.stringify([linuxRoute]) },
  { platform: "win32" as const, osRoute: windowsOutput },
])("Wake socket ($platform)", ({ platform, osRoute }) => {
  afterEach(() => vi.unstubAllEnvs());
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
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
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
    const transport = createDesktopWakeTransport(platform);
    await expect(wakeDevice({ ...input, transport })).resolves.toMatchObject({ status: "sent", onlineConfirmed: false });
    expect(stubs.createSocket.mock.calls).toEqual([["udp4"]]);
    expect(socket.bind).toHaveBeenCalledWith(0, route.sourceIp, expect.any(Function));
    expect(socket.setBroadcast.mock.calls).toEqual([[true]]);
    expect(socket.send.mock.calls).toEqual([[wakePacket(devices[1]!.mac), 9, route.broadcastIp, expect.any(Function)]]);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("closes without sending when the route changes after binding", async () => {
    const changedRoute = platform === "win32" ? osRoute.replaceAll('"index":7', '"index":8') : osRoute.replace("en0", "en1");
    const socket = mockDesktop([osRoute, changedRoute]);
    const transport = createDesktopWakeTransport(platform);
    await expect(wakeDevice({ ...input, transport })).rejects.toMatchObject({ code: "network_error" });
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  if (platform === "win32") {
    it("refuses a different prefix even when source, interface and broadcast are equal", async () => {
      const narrower = osRoute.replaceAll('"prefix":24', '"prefix":25');
      expect(matchesBroadcastRoute("win32", narrower, route)).toBe(true);
      const socket = mockDesktop([osRoute, narrower]);
      const transport = createDesktopWakeTransport(platform);
      await expect(wakeDevice({ ...input, transport })).rejects.toMatchObject({ code: "network_error" });
      expect(socket.send).not.toHaveBeenCalled();

      mockDesktop([narrower]);
      await expect(wakeDevice({ ...input, transport })).rejects.toMatchObject({ code: "bad_params" });
      expect(stubs.createSocket).not.toHaveBeenCalled();
    });
  }

  it("does not inspect routes or open a socket when the interface has no matching site inventory", async () => {
    mockDesktop([osRoute]);
    const transport = createDesktopWakeTransport(platform);
    await expect(wakeDevice({ ...input, devices: devices.slice(1), transport })).rejects.toMatchObject({ code: "bad_params" });
    expect(stubs.route).not.toHaveBeenCalled();
    expect(stubs.createSocket).not.toHaveBeenCalled();
  });

  it("does not open a socket when route inspection is unavailable", async () => {
    mockDesktop([]);
    stubs.route.mockImplementation((_file, _args, _options, callback) => callback(new Error("Unavailable")));
    const transport = createDesktopWakeTransport(platform);
    await expect(wakeDevice({ ...input, transport })).rejects.toMatchObject({ code: "bad_params" });
    expect(stubs.createSocket).not.toHaveBeenCalled();
  });
});

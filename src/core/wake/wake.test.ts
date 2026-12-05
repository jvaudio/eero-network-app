import { describe, expect, it, vi } from "vitest";
import {
  assessWakeTarget, resolveWakeDeviceRoute, selectWakeInterface, wakeDevice, wakePacket, wakeSubnet,
  type WakeDevice, type WakeInterface, type WakeRoute, type WakeRouteInput,
} from "./index";

const sleeper: WakeDevice = {
  id: "sleeper", name: "Synthetic desktop", mac: "00:23:45:67:89:AB", privateMac: false,
  connected: false, blocked: false, paused: false, ssid: "main", band: null,
  lastKnownBand: "wired", ipv4: "192.0.2.50",
};
const localDevice: WakeDevice = {
  ...sleeper, id: "local", name: "Synthetic sender", mac: "02:00:00:00:00:01", ipv4: "192.0.2.45",
  privateMac: true, band: "5", lastKnownBand: "5", connected: true,
};
const localInterface: WakeInterface = {
  name: "lan0", sourceIp: "192.0.2.45", netmask: "255.255.255.0", mac: "02-00-00-00-00-01", internal: false,
};
const input: WakeRouteInput = {
  devices: [sleeper, localDevice], lan: { subnet: "192.0.2.0/24", gatewayIp: "192.0.2.1" },
};
const route: WakeRoute = { interfaceName: "lan0", sourceIp: "192.0.2.45", broadcastIp: "192.0.2.255" };

describe("Wake target eligibility", () => {
  it("uses the unique site inventory record and a documented wired connection", () => {
    expect(assessWakeTarget(input.devices, "sleeper")).toEqual({ eligible: true });
    expect(assessWakeTarget(input.devices, sleeper.mac)).toMatchObject({ eligible: false });
    expect(assessWakeTarget([...input.devices, { ...sleeper }], "sleeper")).toMatchObject({ eligible: false });
    expect(assessWakeTarget([...input.devices, { ...sleeper, id: "duplicate" }], "sleeper")).toMatchObject({ eligible: false });
  });

  it.each<Partial<WakeDevice>>([
    { connected: true }, { paused: true }, { blocked: true }, { ssid: "guest" }, { ssid: null },
    { lastKnownBand: "5" }, { lastKnownBand: null }, { privateMac: true },
    { mac: "02:23:45:67:89:AB" }, { mac: "01:23:45:67:89:AB" }, { mac: "FF:FF:FF:FF:FF:FF" },
    { mac: "00:00:00:00:00:00" }, { mac: "00-23:45:67:89:AB" }, { mac: "" },
  ])("rejects an ineligible inventory record %j", (patch) => {
    expect(assessWakeTarget([{ ...sleeper, ...patch }], "sleeper")).toMatchObject({ eligible: false });
  });
});

describe("Wake LAN scope", () => {
  it("accepts a unique interface with exact network and same-site inventory evidence", () => {
    expect(selectWakeInterface(input, [localInterface])).toEqual(route);
  });

  it("rejects an overlapping interface even if one of the interfaces matches the inventory", () => {
    expect(selectWakeInterface(input, [localInterface, { ...localInterface, name: "tun0", sourceIp: "192.0.2.10" }])).toBeNull();
    expect(selectWakeInterface(input, [{ ...localInterface, netmask: "255.255.0.0" }])).toBeNull();
    const overlapping = { ...localInterface, sourceIp: "192.0.3.45", netmask: "255.255.254.0", name: "tun0" };
    expect(selectWakeInterface(input, [localInterface, overlapping])).toBeNull();
  });

  it("rejects a same-subnet adapter from another site, and blocked or guest inventory records", () => {
    expect(selectWakeInterface({ ...input, devices: [sleeper] }, [localInterface])).toBeNull();
    for (const patch of [{ ipv4: "192.0.2.9" }, { ssid: "guest" as const }, { blocked: true }, { connected: false }]) {
      expect(selectWakeInterface({ ...input, devices: [sleeper, { ...localDevice, ...patch }] }, [localInterface])).toBeNull();
    }
  });

  it("calculates a directed IPv4 broadcast from the actual CIDR", () => {
    expect(wakeSubnet({ subnet: "192.0.2.64/26", gatewayIp: "192.0.2.65" })).toMatchObject({
      netmask: "255.255.255.192", broadcastIp: "192.0.2.127",
    });
  });

  it.each([
    { subnet: "0.0.0.0/0", gatewayIp: "192.0.2.1" },
    { subnet: "192.0.2.4/24", gatewayIp: "192.0.2.1" },
    { subnet: "192.0.2.0/24", gatewayIp: "198.51.100.1" },
    { subnet: "192.0.2.0/24", gatewayIp: "192.0.2.255" },
    { subnet: "192.0.2.0/31", gatewayIp: "192.0.2.1" },
    { subnet: "127.0.0.0/8", gatewayIp: "127.0.0.1" },
    { subnet: "169.254.0.0/16", gatewayIp: "169.254.0.1" },
    { subnet: "224.0.0.0/24", gatewayIp: "224.0.0.1" },
    { subnet: null, gatewayIp: null },
  ])("rejects unusable LAN evidence %j", (lan) => {
    expect(wakeSubnet(lan)).toBeNull();
  });
});

describe("Wake dispatch", () => {
  function setup() {
    const transport = {
      resolveRoute: vi.fn(async (): Promise<WakeRoute | null> => route),
      send: vi.fn(async () => undefined),
    };
    return { ...input, siteId: "site-a", deviceId: "sleeper", confirmed: true, transport };
  }

  it("sends once to the verified route using the inventory MAC, and reports request submission only", async () => {
    const request = setup();
    await expect(resolveWakeDeviceRoute(request)).resolves.toEqual({ eligible: true });
    expect(request.transport.send).not.toHaveBeenCalled();
    await expect(wakeDevice(request)).resolves.toEqual({
      siteId: "site-a", deviceId: "sleeper", status: "sent", onlineConfirmed: false,
    });
    expect(request.transport.send.mock.calls).toEqual([[route, "0023456789ab"]]);
  });

  it("does not resolve or send when the user has not confirmed", async () => {
    const request = setup();
    await expect(wakeDevice({ ...request, confirmed: false })).rejects.toMatchObject({ code: "needs_confirm" });
    expect(request.transport.resolveRoute).not.toHaveBeenCalled();
    expect(request.transport.send).not.toHaveBeenCalled();
  });

  it.each([null, { ...route, broadcastIp: "255.255.255.255" }, { ...route, sourceIp: "198.51.100.5" }])(
    "does not dispatch with absent or invalid host route evidence %j", async (hostRoute) => {
      const request = setup();
      request.transport.resolveRoute.mockResolvedValue(hostRoute);
      await expect(wakeDevice(request)).rejects.toMatchObject({ code: "bad_params" });
      expect(request.transport.send).not.toHaveBeenCalled();
    },
  );

  it("maps a sender failure without leaking host details", async () => {
    const request = setup();
    request.transport.send.mockRejectedValue(new Error("private host details"));
    await expect(wakeDevice(request)).rejects.toMatchObject({
      code: "network_error", message: "The desktop could not send the wake request.",
    });
  });

  it("encodes one magic packet for the single target", () => {
    const mac = "0023456789ab";
    expect(wakePacket(mac).toString("hex")).toBe("ff".repeat(6) + mac.repeat(16));
    expect(() => wakePacket("020000000001")).toThrow();
  });
});

import { isIPv4 } from "node:net";
import { win32 } from "node:path";
import { z } from "zod";

import type { WakeRoute } from "../core/wake";

export const WINDOWS_ROUTE_TIMEOUT_MS = 8000;

// Only the source and destination values vary, through the child environment.
const routeCommand = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Import-Module "$PSHOME\Modules\NetTCPIP\NetTCPIP.psd1"
$destination = $env:EERO_WAKE_BROADCAST
$source = $env:EERO_WAKE_SOURCE

function Select-WakeRoute($route) {
    @{
        index = $route.InterfaceIndex
        alias = $route.InterfaceAlias
        family = [string]$route.AddressFamily
        destination = $route.DestinationPrefix
        nextHop = $route.NextHop
    }
}

function Select-WakeAddress($address) {
    @{
        index = $address.InterfaceIndex
        alias = $address.InterfaceAlias
        family = [string]$address.AddressFamily
        ip = $address.IPAddress
        prefix = $address.PrefixLength
        state = [string]$address.AddressState
        skipAsSource = $address.SkipAsSource
    }
}

$exactRoutes = @(Get-NetRoute -AddressFamily IPv4 -PolicyStore ActiveStore -DestinationPrefix "$destination/32")
$selected = @(Find-NetRoute -RemoteIPAddress $destination)
if ($selected.Count -ne 2) { throw 'Unexpected result from Find-NetRoute.' }
$addresses = @(Get-NetIPAddress -AddressFamily IPv4 -PolicyStore ActiveStore -IPAddress $source)
if ($addresses.Count -ne 1) { throw 'The source address is ambiguous.' }
$interfaces = @(Get-NetIPInterface -AddressFamily IPv4 -PolicyStore ActiveStore -InterfaceIndex $addresses[0].InterfaceIndex)
$result = @{
    routes = @($exactRoutes | ForEach-Object { Select-WakeRoute $_ })
    bestRoutes = @($selected | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_NetRoute' } | ForEach-Object { Select-WakeRoute $_ })
    bestAddresses = @($selected | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_NetIPAddress' } | ForEach-Object { Select-WakeAddress $_ })
    addresses = @($addresses | ForEach-Object { Select-WakeAddress $_ })
    interfaces = @($interfaces | ForEach-Object {
        @{
            index = $_.InterfaceIndex
            alias = $_.InterfaceAlias
            family = [string]$_.AddressFamily
            state = [string]$_.ConnectionState
            weakHostSend = [string]$_.WeakHostSend
        }
    })
}
$result | ConvertTo-Json -Depth 4 -Compress
`;

const windowsInterface = z.object({
  index: z.number().int().positive().max(0xffffffff),
  alias: z.string().min(1),
  family: z.literal("IPv4"),
});
const windowsRoute = windowsInterface.extend({
  destination: z.string(),
  nextHop: z.literal("0.0.0.0"),
});
const windowsAddress = windowsInterface.extend({
  ip: z.ipv4(),
  prefix: z.number().int().min(1).max(30),
  state: z.literal("Preferred"),
  skipAsSource: z.literal(false),
});
const routeEvidence = z.object({
  routes: z.tuple([windowsRoute]),
  bestRoutes: z.tuple([windowsRoute]),
  addresses: z.tuple([windowsAddress]),
  bestAddresses: z.tuple([windowsAddress]),
  interfaces: z.tuple([windowsInterface.extend({
    state: z.literal("Connected"),
    weakHostSend: z.literal("Disabled"),
  })]),
});

function isLanIPv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return first !== undefined && first > 0 && first !== 127 && first < 224 &&
    !(first === 169 && second === 254);
}

export type WindowsBroadcastProof = { interfaceIndex: number; prefix: number };

export function windowsBroadcastProof(output: string, route: WakeRoute): WindowsBroadcastProof | null {
  if (!isLanIPv4(route.sourceIp) || !isLanIPv4(route.broadcastIp)) return null;
  try {
    const evidence = routeEvidence.safeParse(JSON.parse(output));
    if (!evidence.success) return null;
    const { routes: [exact], bestRoutes: [best], addresses: [address], bestAddresses: [preferred], interfaces: [nic] } = evidence.data;
    const destination = `${route.broadcastIp}/32`;
    if (exact.destination !== destination || best.destination !== destination ||
        address.ip !== route.sourceIp || preferred.ip !== route.sourceIp || address.prefix !== preferred.prefix) return null;

    const source = address.ip.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
    const hostBits = 2 ** (32 - address.prefix) - 1;
    const broadcast = (source | hostBits) >>> 0;
    if (source === broadcast || (source & hostBits) === 0 ||
        [24, 16, 8, 0].map((shift) => (broadcast >>> shift) & 255).join(".") !== route.broadcastIp) return null;

    return [exact, best, address, preferred, nic].every(
      (entry) => entry.index === nic.index && entry.alias === route.interfaceName,
    ) ? { interfaceIndex: nic.index, prefix: address.prefix } : null;
  } catch {
    return null;
  }
}

export function windowsRouteCommand(route: WakeRoute, hostEnvironment: NodeJS.ProcessEnv) {
  const systemRoot = hostEnvironment.SystemRoot;
  if (!systemRoot || !/^[a-z]:\\(?:[^\\/:*?"<>|]+\\)*[^\\/:*?"<>|]+$/i.test(systemRoot) ||
      systemRoot.split("\\").some((part) => part === ".." || part === ".") ||
      !isLanIPv4(route.sourceIp) || !isLanIPv4(route.broadcastIp)) return null;

  const systemDirectory = hostEnvironment.PROCESSOR_ARCHITEW6432 ? "Sysnative" : "System32";
  return {
    file: win32.join(systemRoot, systemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(routeCommand, "utf16le").toString("base64")],
    options: {
      env: { SystemRoot: systemRoot, EERO_WAKE_SOURCE: route.sourceIp, EERO_WAKE_BROADCAST: route.broadcastIp },
      windowsHide: true,
      timeout: WINDOWS_ROUTE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    },
  };
}

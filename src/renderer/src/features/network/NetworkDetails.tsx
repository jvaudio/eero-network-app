import { ArrowUpRight, ChevronRight, X } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { Link, pathFor } from "~/app/router";
import { bandLabel } from "~/components/ui/band-badge";
import { Button } from "~/components/ui/button";
import { popoverSurface } from "~/components/ui/popover";
import { Status } from "~/components/ui/status";
import { WakeDeviceAction } from "~/features/controls/WakeDeviceAction";
import { cn } from "~/lib/utils";
import { formatBytes, formatMbps, formatRelative } from "../../../../core/format";
import { topologyNodeId, type NetworkTopologySnapshot, type TopologyFreshness, type TopologyNode } from "../../../../core/networkTopology";
import { WIRED_STATE_LABEL, lastKnownWired, type WiredLink } from "./networkLinkHealth";
import { topologyIcon, topologyStatus } from "./nodePresentation";

type EntityNode = Exclude<TopologyNode, { kind: "group" }>;
type DetailRow = [label: string, value: ReactNode];

function feedNote(feed?: TopologyFreshness): string | null {
  return feed?.state === "loading" ? "Loading" : feed?.state === "stale" ? "Last available read"
    : feed?.state === "unavailable" ? "Unavailable" : null;
}

function fieldValue(value: string | null, feed?: TopologyFreshness): string {
  const note = feedNote(feed);
  return value ? [value, feed?.state === "stale" ? note : null].filter(Boolean).join(" · ") : note ?? "Not reported";
}

function eeroLabel(snapshot: NetworkTopologySnapshot, id: string | null): string | null {
  return id ? snapshot.nodes.get(topologyNodeId(snapshot.networkId, "eero", id))?.label ?? null : null;
}

function wiredLabel(link: WiredLink, port?: string | null): string {
  const speed = link.speedMbps === null ? null : formatMbps(link.speedMbps);
  const rating = link.supportedMbps !== null ? `${formatMbps(link.supportedMbps)} port rating`
    : link.state === "disconnected" ? null : "Port rating unreported";
  return [WIRED_STATE_LABEL[link.state], port, speed, rating].filter(Boolean).join(" · ");
}

function detailRows(node: EntityNode, snapshot: NetworkTopologySnapshot, wiredLink?: WiredLink): DetailRow[] {
  const parent = node.parentId ? snapshot.nodes.get(node.parentId) : undefined;
  const root = snapshot.nodes.get(snapshot.rootId);
  const network = root?.kind === "network" ? root.network : undefined;
  const bridgeMode = network?.connectionMode === "bridged";
  if (node.kind === "network") {
    const gateway = [...snapshot.nodes.values()].find((item) => item.kind === "eero" && item.eero.isGateway);
    const mode = bridgeMode ? "Bridge" : network?.connectionMode === "nat" ? "Router" : network?.connectionMode === "ipPassthrough" ? "IP passthrough" : null;
    return [
      ["Network mode", fieldValue(mode, snapshot.freshness.network)],
      [bridgeMode ? "Mesh gateway location" : "Gateway location", fieldValue(gateway?.label ?? null, snapshot.freshness.eeros)],
      [bridgeMode ? "Upstream router" : "Internet provider", bridgeMode ? "Unknown" : fieldValue(network?.isp ?? null, snapshot.freshness.network)],
    ];
  }

  if (node.kind === "eero") {
    const { eero, role } = node;
    const signal = eero.signalDbm !== null ? `${eero.signalDbm} dBm`
      : eero.meshBars !== null ? `${eero.meshBars} of 5 bars` : null;
    const upstream = parent?.kind === "eero" ? parent.label : node.link.reason;
    return [
      ["Role", role], ["Model", eero.model ?? "Not reported"], ["Configured location", eero.location || "Not reported"],
      ...(eero.isGateway ? [[bridgeMode ? "Upstream router" : "Internet provider", node.link.reason ?? (bridgeMode ? "Unknown" : network?.isp ?? "Not reported")] as DetailRow]
        : [["Upstream eero", upstream ?? "Unknown"], ["Backhaul", eero.backhaul === "wired" ? "Ethernet" : eero.backhaul === "wireless" ? "Wireless" : "Not reported"],
          eero.backhaul === "wired" ? ["Ethernet link", wiredLink ? wiredLabel(wiredLink) : "Not reported"]
            : ["Signal", signal ?? "Not reported"]] as DetailRow[]),
      ["Attached clients", node.children.filter((id) => snapshot.nodes.get(id)?.kind === "device").length],
    ];
  }

  const device = node.device;
  const wired = node.link.kind === "wired" && device.connected;
  const historicalEthernet = lastKnownWired(node);
  const port = node.attachedEeroId && device.wiredPort ? `Port ${device.wiredPort.port}` : null;
  const speed = device.wiredPort?.speedMbps;
  const linkSpeed = [speed !== null && speed !== undefined ? formatMbps(speed) : null,
    device.link?.rxMbps != null ? `↓ ${formatMbps(device.link.rxMbps)}` : null,
    device.link?.txMbps != null ? `↑ ${formatMbps(device.link.txMbps)}` : null];
  const linkDetails = [port, ...(speed !== null && speed !== undefined ? linkSpeed.slice(0, 1) : linkSpeed.slice(1))].filter(Boolean).join(" · ");
  const connectedLocation = eeroLabel(snapshot, node.attachedEeroId);
  const historicalLocation = eeroLabel(snapshot, node.historicalEeroId);
  const type = device.inferredType ?? device.type;
  const profile = device.profileId ? fieldValue(node.profileName, snapshot.freshness.profiles) : "Unassigned";
  const usage = node.usage ? (
    <>
      <span className="block">Download {formatBytes(node.usage.down)}</span>
      <span className="block">Upload {formatBytes(node.usage.up)}</span>
      {snapshot.freshness.usage?.state === "stale" && <span className="text-muted-foreground">Last available read</span>}
    </>
  ) : feedNote(snapshot.freshness.usage) ?? "Not reported";
  return [
    ["Type / model", device.model ?? (type === "generic" ? "Unknown device" : type.replaceAll("_", " "))],
    ["Profile", profile],
    [device.connected ? "Connected eero location" : "Last known eero location",
      device.connected ? node.link.reason ?? connectedLocation ?? "Not reported" : historicalLocation ?? "Not reported"],
    ["Connection", device.connected ? node.link.reason && node.link.kind === "unknown" ? "Unknown"
      : wired ? "Ethernet" : device.band ? bandLabel(device.band) : "Band not reported" : historicalEthernet ? "Offline · last known Ethernet" : "Offline"],
    wiredLink ? ["Ethernet link", wiredLabel(wiredLink, port)] : [wired ? "Wired link" : "Signal",
      wired ? linkDetails || "Not reported" : device.signal?.dbm != null ? `${device.signal.dbm} dBm` : "Not reported"],
    ["Usage · last 24 hours", usage],
    ["Last seen", device.lastActive ? <time dateTime={device.lastActive}>{formatRelative(device.lastActive, Date.now(), network?.timezone ?? "UTC")}</time> : "Not reported"],
  ];
}

function DetailsContent({ node, snapshot, path, wiredLink }: {
  node: EntityNode; snapshot: NetworkTopologySnapshot; path?: readonly string[]; wiredLink?: WiredLink;
}) {
  const Icon = topologyIcon(node);
  const status = topologyStatus(node);
  const feed = node.kind === "device" ? snapshot.freshness.devices : node.kind === "eero" ? snapshot.freshness.eeros : snapshot.freshness.network;
  return (
    <>
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-muted text-muted-foreground">
          <Icon aria-hidden="true" className="size-5" />
        </div>
        <div className="min-w-0">
          <div className="wrap-anywhere text-sm font-semibold">{node.label}</div>
          <Status tone={status.tone}>{status.label}</Status>
          {feed?.state === "stale" && <span className="ms-2 text-xs text-muted-foreground">Last available read</span>}
        </div>
      </div>
      {path && path.length > 1 && (
        <div className="mt-3 border-b border-border/60 pb-3 text-xs">
          <div className="text-muted-foreground">Topology path</div>
          <ol aria-label="Topology path" className="mt-1 flex flex-wrap gap-x-1 gap-y-0.5 wrap-anywhere">
            {path.toReversed().map((id, index) => (
              <li key={id} className="inline-flex min-w-0 items-start gap-1">
                {index > 0 && <ChevronRight aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-muted-foreground rtl:rotate-180" />}
                <span className={id === node.id ? "font-medium" : "text-muted-foreground"}>{snapshot.nodes.get(id)?.label}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      <dl className="mt-3 space-y-1.5 text-xs">
        {detailRows(node, snapshot, wiredLink).map(([label, value]) => (
          <div key={label} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 wrap-anywhere">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function NetworkDetails({ node, snapshot, wiredLink, path, onClose, closeRef, onOpenHistory, overlay = false }: {
  node: EntityNode; snapshot: NetworkTopologySnapshot; path: readonly string[]; wiredLink?: WiredLink;
  onClose: () => void; closeRef: React.Ref<HTMLButtonElement>; onOpenHistory?: () => void; overlay?: boolean;
}) {
  const route = node.kind === "eero" ? pathFor("eero", { eeroId: node.entityId })
    : node.kind === "device" ? pathFor("device", { deviceId: node.entityId }) : null;
  return (
    <aside aria-label={`Details for ${node.label}`} data-map-details-overlay={overlay || undefined} className={overlay
      ? cn(popoverSurface, "no-drag absolute end-3 top-3 z-20 flex max-h-[calc(100%-1.5rem)] w-80 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden")
      : "order-first rounded-xl border border-border bg-card p-4 xl:order-none"}>
      <div className={cn("flex shrink-0 items-center justify-between gap-2", overlay ? "border-b border-border/60 px-4 py-2" : "mb-3")}>
        <h2 className="text-xs font-medium text-muted-foreground">Node details</h2>
        <Button ref={closeRef} size="icon-sm" variant="ghost-muted" aria-label="Close details" onClick={onClose}><X /></Button>
      </div>
      <div className={overlay ? "min-h-0 overflow-y-auto overscroll-contain p-4" : undefined}>
        <DetailsContent node={node} snapshot={snapshot} path={path} wiredLink={wiredLink} />
        {node.kind === "device" && (
          <div className="mt-3 empty:hidden"><WakeDeviceAction networkId={snapshot.networkId} device={node.device} /></div>
        )}
        {onOpenHistory && <Button variant="outline" size="sm" className="mt-3" onClick={onOpenHistory}>Connection history</Button>}
        {route && (
          <Link to={route} className="mt-4 inline-flex items-center gap-1 rounded text-xs font-medium underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
            {node.kind === "eero" ? "Open eero details" : "Open device details"} <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </Link>
        )}
      </div>
    </aside>
  );
}

export function NetworkPreview({ node, snapshot, wiredLink, anchor, tooltipId, onEnter, onLeave }: {
  node: EntityNode; snapshot: NetworkTopologySnapshot; anchor: HTMLElement; wiredLink?: WiredLink;
  tooltipId: string; onEnter: () => void; onLeave: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const reposition = () => {
      const preview = element.current;
      if (!preview || !anchor.isConnected) return;
      const box = anchor.getBoundingClientRect();
      const { width, height } = preview.getBoundingClientRect();
      const margin = 8;
      const maxLeft = window.innerWidth - width - margin;
      const maxTop = window.innerHeight - height - margin;
      const viewport = anchor.closest("[data-map-viewport]")?.getBoundingClientRect();
      const above = box.top - height - margin;
      const below = box.bottom + margin;
      const side = box.right + margin;
      const fitsBeside = side <= maxLeft;
      // Keep the eero's preview above its downstream branch when there is room.
      const preferAbove = node.kind === "eero" && viewport && above >= margin;
      const left = preferAbove ? box.left + (box.width - width) / 2
        : fitsBeside ? side : Math.min(maxLeft, Math.max(box.left, innerWidth - width - 24));
      const top = preferAbove ? above : fitsBeside ? box.top : below <= maxTop ? below : above;
      preview.style.left = `${Math.max(margin, Math.min(left, maxLeft))}px`;
      preview.style.top = `${Math.max(margin, Math.min(top, maxTop))}px`;
      const visibleTop = Math.max(0, viewport?.top ?? 0);
      const visibleBottom = Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight);
      const visibleLeft = Math.max(0, viewport?.left ?? 0);
      const visibleRight = Math.min(window.innerWidth, viewport?.right ?? window.innerWidth);
      preview.style.visibility = box.bottom > visibleTop && box.top < visibleBottom && box.right > visibleLeft && box.left < visibleRight ? "visible" : "hidden";
    };
    const describedBy = anchor.getAttribute("aria-describedby");
    anchor.setAttribute("aria-describedby", [describedBy, tooltipId].filter(Boolean).join(" "));
    const observer = new ResizeObserver(reposition);
    observer.observe(anchor);
    if (element.current) observer.observe(element.current);
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    reposition();
    return () => {
      if (describedBy === null) anchor.removeAttribute("aria-describedby");
      else anchor.setAttribute("aria-describedby", describedBy);
      observer.disconnect();
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, node.kind, tooltipId]);

  return createPortal(
    <div id={tooltipId} role="tooltip" ref={element} onPointerEnter={onEnter} onPointerLeave={onLeave}
      className={cn(popoverSurface, "no-drag fixed z-50 max-h-[calc(100dvh-1rem)] w-80 max-w-[calc(100dvw-1rem)] overflow-y-auto p-3.5")}
    >
      <DetailsContent node={node} snapshot={snapshot} wiredLink={wiredLink} />
    </div>,
    document.body,
  );
}

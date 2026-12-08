import { Globe } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";

import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { WIRED_STATE_LABEL, lastKnownWired, networkMapLinkStyle, networkMapSignal, type WiredLink } from "./networkLinkHealth";
import { fitNetworkMap, layoutNetworkMap, linePath, type MapEdge } from "./networkMapLayout";
import { layoutNetworkTopology } from "./networkTopologyLayout";
import { topologyCaption, topologyIcon } from "./nodePresentation";

export type NetworkMapViewport = { x: number; y: number; zoom: number | null };
export type NetworkMapHighlight = { mode: "path" | "branch"; nodes: readonly string[] };

interface NetworkMapProps {
  snapshot: NetworkTopologySnapshot;
  wiredLinks: ReadonlyMap<string, WiredLink>;
  includedIds: ReadonlySet<string> | null;
  selectedId: string | null;
  detailsOverlay: ReactNode;
  selection: NetworkMapHighlight | null;
  preview: NetworkMapHighlight | null;
  previousViewport: RefObject<NetworkMapViewport | null>;
  onOpenHistory?: () => void;
  historical?: boolean;
  variant?: "map" | "topology";
  onInspect?: (id: string, anchor: HTMLElement) => void;
  onPin?: (id: string) => void;
  onClearSelection?: () => void;
  onPreview?: (id: string, anchor: HTMLElement, source: "pointer" | "focus") => void;
  onPreviewLeave?: (id: string, source: "pointer" | "focus") => void;
}

const WIRELESS_DASH = "3 4";

const SIGNAL_STYLES = {
  strong: { label: "Strong", color: "text-[color:color-mix(in_srgb,var(--color-success)_35%,var(--series-aqua))]" },
  medium: { label: "Medium", color: "text-[color:var(--series-yellow)]" },
  weak: { label: "Weak", color: "text-destructive" },
};

const WIRED_TONES = {
  connected: SIGNAL_STYLES.strong.color,
  slow: SIGNAL_STYLES.medium.color,
  disconnected: SIGNAL_STYLES.weak.color,
} satisfies Record<WiredLink["state"], string>;

function linkLabel(node: TopologyNode, wired: WiredLink | undefined) {
  if (!node.parentId) return null;
  if (lastKnownWired(node)) return "Disconnected, last known connection was Ethernet";
  const style = networkMapLinkStyle(node);
  if (style === "wired") return wired ? `Ethernet, ${WIRED_STATE_LABEL[wired.state]}` : "Ethernet, status unreported";
  if (style === "wireless") return "Wi-Fi";
  const kind = node.link.kind === "unknown" ? "link" : node.link.kind;
  if (node.link.provenance === "inferred") return `Inferred ${kind}`;
  if (node.link.provenance === "unresolved") return `Unresolved ${kind}`;
  if (node.link.provenance === "reported" && kind === "link") return "Reported link, type unknown";
  return "Group membership";
}

function edgeAppearance(node: TopologyNode, wired: WiredLink | undefined) {
  const medium = networkMapLinkStyle(node);
  const signal = networkMapSignal(node);
  const color = wired ? WIRED_TONES[wired.state] : signal ? SIGNAL_STYLES[signal].color
    : medium === "neutral" ? "text-muted-foreground/60" : "text-muted-foreground";
  return { medium, signal, state: wired?.state, color, dash: medium === "wireless" ? WIRELESS_DASH : undefined };
}

function LegendLine({ label, color, dash }: { label: string; color: string; dash?: string }) {
  return (
    <li className="flex items-center gap-1.5">
      <svg aria-hidden="true" className={cn("h-2 w-5", color)}>
        <line x1="1" y1="4" x2="19" y2="4" stroke="currentColor" strokeWidth="2" strokeDasharray={dash} strokeLinecap="round" />
      </svg>
      {label}
    </li>
  );
}

function renderEdge({ node, points, path }: MapEdge, wired: WiredLink | undefined,
  historical: boolean, traced = false) {
  const { medium, signal, state, color, dash } = edgeAppearance(node, wired);
  const upstream = historical && node.kind !== "device";
  return <path key={node.id} data-map-edge={traced ? undefined : node.id} data-map-trace-edge={traced ? node.id : undefined}
    data-map-link={medium} data-map-signal={upstream ? undefined : signal ?? undefined}
    data-wired-state={state} d={path ?? linePath(points)} className={upstream ? "text-muted-foreground" : color} strokeDasharray={dash} />;
}

export function NetworkMap({
  snapshot, wiredLinks, includedIds, selectedId, detailsOverlay, selection, preview, previousViewport,
  onInspect, onPin, onClearSelection, onPreview, onPreviewLeave, onOpenHistory, historical = false, variant = "map",
}: NetworkMapProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const compact = size.width > 0 && size.width < 700;
  const topology = variant === "topology";
  const layout = useMemo(() => {
    const arrange = topology ? layoutNetworkTopology : layoutNetworkMap;
    return arrange(snapshot, includedIds, expanded, selectedId, compact);
  }, [snapshot, includedIds, expanded, selectedId, compact, topology]);
  const previewId = preview?.nodes[0];
  const activePreview = previewId && layout.nodes.has(previewId) ? preview : null;
  const highlight = activePreview ?? (selectedId && layout.nodes.has(selectedId) ? selection : null);
  const highlightingBranch = highlight?.mode === "branch";
  const highlightedNodes = useMemo(() => new Set(highlight?.nodes), [highlight]);
  const highlightedEdges = useMemo(() => highlightedNodes.size ? layout.edges.filter(({ node }) =>
    node.parentId && highlightedNodes.has(node.parentId) && highlightedNodes.has(node.id)) : [], [layout, highlightedNodes]);
  const dimLinks = highlightingBranch || highlightedEdges.length > 0;
  const edgePaths = useMemo(() => layout.edges.map((edge) => renderEdge(edge, wiredLinks.get(edge.node.id), historical)),
    [layout.edges, wiredLinks, historical]);
  const viewport = useRef<HTMLDivElement>(null);
  const nodeButtons = useRef(new Map<string, HTMLButtonElement>());
  const pan = useRef<{ pointerId: number; x: number; y: number; left: number; top: number; scrollable: boolean } | null>(null);
  const dragged = useRef(false);
  const scrollAfterZoom = useRef<{ x: number; y: number } | null>(null);
  const expansionAnchor = useRef<{ id: string; x: number; y: number } | null>(null);
  const helpId = useId();
  const [restoredViewport] = useState(() => previousViewport.current);
  const needsRestore = useRef(restoredViewport?.zoom != null);
  const [manualZoom, setManualZoom] = useState(restoredViewport?.zoom ?? null);
  const [expansionZoom, setExpansionZoom] = useState<number | null>(null);
  const matchedZoom = fitNetworkMap(layout, size, topology ? 1.15 : 3);
  const heldZoom = manualZoom ?? (expanded.size ? expansionZoom : null);
  const zoom = heldZoom ?? matchedZoom;
  const displayWidth = layout.width * zoom;
  const displayHeight = layout.height * zoom;
  const diagramLeft = Math.max(0, (size.width - displayWidth) / 2);
  const diagramTop = Math.max(0, (size.height - displayHeight) / 2);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const selected = selectedId ? layout.nodes.get(selectedId) : undefined;
  const tabStopId = focusedId && layout.nodes.has(focusedId) ? focusedId : selected?.node.id ?? layout.hubId;

  function rememberViewport() {
    const container = viewport.current;
    if (!container) return;
    previousViewport.current = { x: container.scrollLeft, y: container.scrollTop, zoom: manualZoom };
  }

  useLayoutEffect(() => {
    const container = viewport.current;
    if (!container) return;
    const syncSize = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (!width || !height) return;
      setSize((prior) => prior.width === width && prior.height === height ? prior : { width, height });
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!needsRestore.current || !size.width || !size.height || !restoredViewport) return;
    needsRestore.current = false;
    viewport.current?.scrollTo(restoredViewport.x, restoredViewport.y);
  }, [restoredViewport, size]);

  useLayoutEffect(() => {
    const destination = scrollAfterZoom.current;
    if (!destination) return;
    viewport.current?.scrollTo(destination.x, destination.y);
    scrollAfterZoom.current = null;
    rememberViewport();
  }, [zoom, diagramLeft, diagramTop]);

  useLayoutEffect(() => {
    const anchor = expansionAnchor.current;
    if (!anchor) return;
    expansionAnchor.current = null;
    const card = layout.nodes.get(anchor.id);
    if (!card) return;
    viewport.current?.scrollTo(diagramLeft + (card.x + card.width / 2) * zoom - anchor.x,
      diagramTop + (card.y + card.height / 2) * zoom - anchor.y);
  }, [layout.nodes, zoom, diagramLeft, diagramTop]);

  function moveTo(scale: number, x: number, y: number) {
    const container = viewport.current;
    if (!container) return;
    const offsetX = Math.max(0, (size.width - layout.width * scale) / 2);
    const offsetY = Math.max(0, (size.height - layout.height * scale) / 2);
    const position = { x: offsetX + x * scale - size.width / 2, y: offsetY + y * scale - size.height / 2 };
    if (scale === zoom) {
      container.scrollTo(position.x, position.y);
      rememberViewport();
    } else {
      scrollAfterZoom.current = position;
      setManualZoom(scale);
    }
  }

  function zoomBy(factor: number) {
    const container = viewport.current;
    if (!container) return;
    const minZoom = Math.min(0.08, matchedZoom);
    moveTo(
      Math.min(Math.max(3, matchedZoom * 2), Math.max(minZoom, zoom * factor)),
      (container.scrollLeft + size.width / 2 - diagramLeft) / zoom,
      (container.scrollTop + size.height / 2 - diagramTop) / zoom,
    );
  }

  function fit() {
    scrollAfterZoom.current = null;
    previousViewport.current = { x: 0, y: 0, zoom: null };
    viewport.current?.scrollTo(0, 0);
    setManualZoom(null);
    setExpansionZoom(null);
  }

  function focusSelected() {
    if (!selected) return;
    nodeButtons.current.get(selected.node.id)?.focus({ preventScroll: true });
    moveTo(Math.max(1, zoom), selected.x + selected.width / 2, selected.y + selected.height / 2);
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    dragged.current = false;
    if (event.pointerType !== "mouse" || event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    const container = event.currentTarget;
    const scrollable = container.scrollWidth > container.clientWidth || container.scrollHeight > container.clientHeight;
    pan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      left: container.scrollLeft, top: container.scrollTop, scrollable };
    container.setPointerCapture(event.pointerId);
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const origin = pan.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    if (!dragged.current && Math.hypot(dx, dy) < 4) return;
    dragged.current = true;
    if (origin.scrollable) event.currentTarget.scrollTo(origin.left - dx, origin.top - dy);
  }

  function stopPan(event: PointerEvent<HTMLDivElement>) {
    if (pan.current?.pointerId === event.pointerId) pan.current = null;
  }

  function clearFromBackground(event: MouseEvent<HTMLDivElement>) {
    if (historical || dragged.current || (event.target as Element).closest("button") || (!preview && !selectedId && !detailsOverlay)) return;
    onClearSelection?.();
    event.currentTarget.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, node: TopologyNode) {
    let destination: string | undefined;
    const parent = node.parentId ? layout.nodes.get(node.parentId)?.node : undefined;
    if (event.key === "ArrowUp") destination = parent?.id;
    else if (event.key === "ArrowDown") destination = node.children.find((id) => layout.nodes.has(id));
    else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      const siblings = parent?.children.filter((id) => layout.nodes.has(id)) ?? [];
      if (event.key === "Home") destination = siblings[0];
      else if (event.key === "End") destination = siblings.at(-1);
      else destination = siblings[siblings.indexOf(node.id) + (event.key === "ArrowRight" ? 1 : -1)];
    } else return;
    event.preventDefault();
    if (destination) nodeButtons.current.get(destination)?.focus();
  }

  return (
    <section
      aria-label={historical ? "Historical connection diagram" : topology ? "Network topology diagram" : "Network diagram"}
      className="flex min-h-64 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/60 bg-card/40"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-3 py-2" role="group" aria-label={topology ? "Topology controls" : "Map controls"}>
        <Button variant="outline" size="tool" onClick={() => zoomBy(0.8)}>Zoom out</Button>
        <Button variant="outline" size="tool" onClick={() => zoomBy(1.25)}>Zoom in</Button>
        <Button variant="outline" size="tool" onClick={fit}>{topology ? "Fit topology" : "Fit map"}</Button>
        <Button variant="outline" size="tool" disabled={!selected} onClick={focusSelected}>Focus selected</Button>
        <output data-tour-map={!historical || undefined} aria-label="Map zoom" className="px-2 text-xs tabular-nums text-muted-foreground">
          {zoom < 0.1 ? (zoom * 100).toFixed(1) : Math.round(zoom * 100)}%
        </output>
        {!historical && <Button variant="outline" size="tool" className="ms-auto" disabled={!onOpenHistory} data-open-connection-history
          title="Select a client to open connection history" onClick={onOpenHistory}>Connection history</Button>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-1 px-3 py-2 text-xs text-muted-foreground">
        <ul aria-label="Ethernet link health" className="flex flex-wrap gap-x-3 gap-y-1">
          <li className="font-medium">Ethernet</li>
          <LegendLine label={WIRED_STATE_LABEL.connected} color={WIRED_TONES.connected} />
          {!historical && <LegendLine label={WIRED_STATE_LABEL.slow} color={WIRED_TONES.slow} />}
          {!historical && <LegendLine label={WIRED_STATE_LABEL.disconnected} color={WIRED_TONES.disconnected} />}
        </ul>
        {historical && <span>Gray upstream links show the current mesh</span>}
        <ul aria-label="Wireless signal strength" className="flex flex-wrap gap-x-3 gap-y-1">
          <li className="font-medium">Wi-Fi signal</li>
          {Object.values(SIGNAL_STYLES).map(({ label, color }) => (
            <LegendLine key={label} label={label} color={color} dash={WIRELESS_DASH} />
          ))}
          <LegendLine label="Unreported" color="text-muted-foreground" dash={WIRELESS_DASH} />
        </ul>
      </div>
      <p id={helpId} className="sr-only">
        {historical ? "Use the timeline controls to change the recording. The diagram shows the recorded client connection in the current mesh layout." : <>Use Up to go to a node's parent and Down to go to its first child. Left and Right move between
        siblings. Home and End go to the first and last sibling. Hover or focus a device to trace its
        path to the gateway, or an eero to highlight its downstream satellites and devices. Click a
        client or eero, or press Space, to pin the highlight. Double-click or press Enter for the details overlay.
        Click empty map space to clear the selection. Connectors show Ethernet health or Wi-Fi signal.</>}
      </p>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={viewport}
          tabIndex={0}
          role="region"
          aria-label={topology ? "Network topology canvas" : "Network organization chart"}
          data-map-viewport
          aria-describedby={helpId}
          className={cn("min-h-0 flex-1 overflow-auto overscroll-contain bg-background/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            (displayWidth > size.width || displayHeight > size.height) && "cursor-grab active:cursor-grabbing")}
          onScroll={rememberViewport}
          onPointerDown={startPan}
          onPointerMove={drag}
          onPointerUp={stopPan}
          onPointerCancel={stopPan}
          onLostPointerCapture={stopPan}
          onClick={clearFromBackground}
        >
          <div className="relative overflow-clip" style={{ width: Math.max(size.width, displayWidth), height: Math.max(size.height, displayHeight) }}>
            <div className="absolute origin-top-left" style={{ left: diagramLeft, top: diagramTop, width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
              <svg
                aria-hidden="true"
                width={layout.width}
                height={layout.height}
                className="pointer-events-none absolute inset-0 text-muted-foreground"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <g data-map-context opacity={dimLinks ? (highlightingBranch || activePreview ? 0.18 : 0.45) : undefined}>
                  {layout.expansionPaths.length > 0 && (
                    <path d={layout.expansionPaths.join(" ")} className="text-muted-foreground/60" strokeWidth="1.5" />
                  )}
                  {edgePaths}
                </g>
                {dimLinks && (
                  <g data-map-trace={historical ? "history" : highlightingBranch ? "branch" : activePreview ? "preview" : "selection"}
                    data-selected-topology-path={!activePreview || undefined} strokeWidth="3.2">
                    {highlightedEdges.map((edge) => renderEdge(edge, wiredLinks.get(edge.node.id), historical, true))}
                  </g>
                )}
              </svg>
              {[...layout.nodes.values()].map(({ node, x, y, width, height }) => {
                const Icon = topology && node.kind === "network" ? Globe : topologyIcon(node);
                const caption = historical && node.kind !== "device" ? null : topologyCaption(node);
                const wired = wiredLinks.get(node.id);
                const link = linkLabel(node, wired);
                const signal = historical && node.kind !== "device" ? null : networkMapSignal(node);
                const isSelected = selectedId === node.id;
                const isHub = layout.hubId === node.id;
                const isHighlighted = highlightedNodes.has(node.id);
                const compact = node.kind === "device";
                const pinnable = node.kind === "device" || node.kind === "eero";
                const role = node.kind === "eero" ? node.role : null;
                const roleLabel = role === "Echo extender" ? "Extender" : role;
                const hasChildren = node.children.some((id) => layout.nodes.has(id));
                return (
                  <button
                    key={node.id}
                    type="button"
                    ref={(element) => {
                      if (element) nodeButtons.current.set(node.id, element);
                      else nodeButtons.current.delete(node.id);
                    }}
                    tabIndex={node.id === tabStopId ? 0 : -1}
                    data-topology-node={node.id}
                    data-tour-client={(!historical && node.kind === "device" && node.device.connected && Boolean(node.attachedEeroId)) || undefined}
                    data-map-hub={isHub || undefined}
                    data-wired-state={wired?.state}
                    aria-pressed={historical || node.kind === "group" ? undefined : isSelected}
                    aria-disabled={historical || undefined}
                    aria-label={[node.label, caption, link, signal && `${SIGNAL_STYLES[signal].label} signal`].filter(Boolean).join(", ")}
                    className={cn(
                      "absolute flex cursor-pointer items-center rounded-md focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                      topology
                        ? "group flex-col text-center"
                        : "gap-1.5 border border-border bg-card px-2 text-left hover:bg-accent",
                      !topology && node.kind === "group" && "border-muted-foreground/40",
                      !topology && isHub && "border-primary/65 bg-accent px-3",
                      !topology && !isSelected && isHighlighted && "border-muted-foreground/70",
                      !topology && isSelected && "border-ring bg-accent ring-1 ring-ring",
                      (highlightingBranch || (historical && dimLinks)) && !isHighlighted && "opacity-40 focus-visible:opacity-100",
                      historical && "cursor-default hover:bg-card",
                    )}
                    style={{ left: x, top: y, width, height, contentVisibility: "auto" }}
                    onClick={(event) => {
                      if (historical) return;
                      if (node.kind === "group") {
                        const child = node.children.find((id) => layout.nodes.has(id));
                        if (child) nodeButtons.current.get(child)?.focus();
                      } else if (pinnable) {
                        if (event.detail < 2) onPin?.(node.id);
                      } else onInspect?.(node.id, event.currentTarget);
                    }}
                    onDoubleClick={!historical && pinnable ? (event) => onInspect?.(node.id, event.currentTarget) : undefined}
                    onPointerEnter={(event) => {
                      if (!historical && event.pointerType !== "touch") onPreview?.(node.id, event.currentTarget, "pointer");
                    }}
                    onPointerLeave={(event) => {
                      if (!historical && event.pointerType !== "touch") onPreviewLeave?.(node.id, "pointer");
                    }}
                    onFocus={(event) => {
                      setFocusedId(node.id);
                      if (!historical) onPreview?.(node.id, event.currentTarget, "focus");
                    }}
                    onBlur={historical ? undefined : () => onPreviewLeave?.(node.id, "focus")}
                    onKeyDown={(event) => {
                      if (!historical && pinnable && event.key === "Enter") {
                        event.preventDefault();
                        if (!event.repeat) onInspect?.(node.id, event.currentTarget);
                      } else navigate(event, node);
                    }}
                  >
                    {topology ? (
                      <>
                        <span className={cn(
                          "grid shrink-0 place-items-center rounded-lg border border-border/80 bg-card text-foreground/85 group-hover:bg-accent",
                          compact ? "size-[34px]" : "size-10",
                          !compact && "shadow-xs",
                          isHub && "border-ring/65 text-foreground",
                          isHighlighted && "border-muted-foreground/80",
                          isSelected && "border-ring bg-accent ring-1 ring-ring",
                        )}>
                          <Icon aria-hidden="true" className={compact ? "size-[19px]" : "size-[21px]"} />
                        </span>
                        <span className={cn("mt-0.5 w-full px-0.5 font-medium", compact
                          ? "line-clamp-2 wrap-anywhere text-[12px] leading-[12px]"
                          : node.kind === "group" ? "line-clamp-2 wrap-anywhere text-[12px] leading-[13px]" : "truncate text-[13px]")}>{node.label}</span>
                        {!compact && (roleLabel || caption) && (
                          <span className="max-w-full truncate px-0.5 text-[10px] text-muted-foreground">
                            {node.kind === "network" ? node.network?.isp ?? caption : roleLabel ?? caption}
                          </span>
                        )}
                        {hasChildren && <span aria-hidden="true" className="absolute bottom-0 size-1.5 rounded-full bg-muted-foreground/65" />}
                      </>
                    ) : (
                      <>
                        <Icon aria-hidden="true" className={cn("shrink-0", isHub ? "size-5 text-primary" : compact ? "size-3.5 text-muted-foreground" : "size-4 text-muted-foreground")} />
                        <span className="min-w-0">
                          <span className={cn("block font-medium", compact || node.kind === "group"
                            ? "line-clamp-2 wrap-anywhere text-[13px] leading-[13px]" : "truncate text-sm")}>{node.label}</span>
                          {!compact && (roleLabel || caption) && (
                            <span className="block truncate text-xs text-muted-foreground">{roleLabel ?? caption}</span>
                          )}
                        </span>
                      </>
                    )}
                  </button>
                );
              })}
              {layout.expansions.map(({ id, label, remaining, expanded: open, ...rect }) => (
                <Button key={id} size="sm" variant="outline"
                  className={cn("absolute", topology && "px-1.5 text-[11px]", highlightingBranch && !highlightedNodes.has(id) && "opacity-40 focus-visible:opacity-100")}
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: topology ? 30 : rect.height }}
                  aria-expanded={open} aria-label={open ? `Show fewer devices for ${label}` : `Show ${remaining} more devices for ${label}`}
                  onClick={() => {
                    const container = viewport.current;
                    const card = layout.nodes.get(id);
                    if (container && card) expansionAnchor.current = { id,
                      x: diagramLeft + (card.x + card.width / 2) * zoom - container.scrollLeft,
                      y: diagramTop + (card.y + card.height / 2) * zoom - container.scrollTop };
                    if (!open && expanded.size === 0) setExpansionZoom(zoom);
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    });
                  }}>
                  {open ? "Show fewer" : `Show ${remaining} more`}
                </Button>
              ))}
            </div>
          </div>
        </div>
        {detailsOverlay}
      </div>
    </section>
  );
}

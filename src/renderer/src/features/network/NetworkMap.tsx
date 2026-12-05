import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { initialNetworkMapZoom, layoutNetworkMap, MAP_NODE_HEIGHT, MAP_NODE_WIDTH } from "./networkMapLayout";
import { topologyCaption, topologyIcon } from "./nodePresentation";

export type NetworkMapViewport = { x: number; y: number; zoom: number; selectedId: string | null };

interface NetworkMapProps {
  snapshot: NetworkTopologySnapshot;
  includedIds: ReadonlySet<string> | null;
  selectedId: string | null;
  initialWidth: number;
  previousViewport: RefObject<NetworkMapViewport | null>;
  onInspect: (id: string, anchor: HTMLElement) => void;
  onPreview: (id: string, anchor: HTMLElement, source: "pointer" | "focus") => void;
  onPreviewLeave: (id: string, source: "pointer" | "focus") => void;
}

const EDGE_STYLES = {
  solid: { label: "Reported wired", dash: undefined },
  dashed: { label: "Reported wireless", dash: "7 4" },
  dotted: { label: "Uncertain link", dash: "1 4" },
  grouping: { label: "Group membership", dash: "8 4 1 4" },
};

function edgeStyle(node: TopologyNode) {
  if (node.link.provenance === "none") return EDGE_STYLES.grouping;
  if (node.link.provenance !== "reported") return EDGE_STYLES.dotted;
  if (node.link.kind === "wired") return EDGE_STYLES.solid;
  if (node.link.kind === "wireless") return EDGE_STYLES.dashed;
  return EDGE_STYLES.dotted;
}

function linkLabel(node: TopologyNode) {
  if (!node.parentId) return null;
  const kind = node.link.kind === "unknown" ? "link" : node.link.kind;
  if (node.link.provenance === "inferred") return `Inferred ${kind}`;
  if (node.link.provenance === "unresolved") return `Unresolved ${kind}`;
  if (node.link.provenance === "reported" && kind === "link") return "Reported link, type unknown";
  return edgeStyle(node).label;
}

export function NetworkMap({
  snapshot, includedIds, selectedId, initialWidth, previousViewport, onInspect, onPreview, onPreviewLeave,
}: NetworkMapProps) {
  const layout = useMemo(() => layoutNetworkMap(snapshot, includedIds), [snapshot, includedIds]);
  const edgePaths = useMemo(() => {
    // Each subpath keeps its own endpoints and starts a new dash sequence.
    const commandsByStyle = new Map<ReturnType<typeof edgeStyle>, string[]>();
    for (const { node, start, end } of layout.edges) {
      const style = edgeStyle(node);
      let commands = commandsByStyle.get(style);
      if (!commands) {
        commands = [];
        commandsByStyle.set(style, commands);
      }
      const middle = (start.x + end.x) / 2;
      commands.push(`M ${start.x} ${start.y} C ${middle} ${start.y} ${middle} ${end.y} ${end.x} ${end.y}`);
    }
    return Array.from(commandsByStyle, ([{ label, dash }, commands]) => (
      <path key={label} d={commands.join(" ")} strokeDasharray={dash} />
    ));
  }, [layout]);
  const viewport = useRef<HTMLDivElement>(null);
  const nodeButtons = useRef(new Map<string, HTMLButtonElement>());
  const pan = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null);
  const scrollAfterZoom = useRef<{ x: number; y: number } | null>(null);
  const helpId = useId();
  const [restoredViewport] = useState(() => previousViewport.current);
  const [zoom, setZoom] = useState(() => restoredViewport?.zoom ?? initialNetworkMapZoom(layout.width, initialWidth));
  const centeredSelection = useRef(restoredViewport?.selectedId);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const selected = selectedId ? layout.nodes.get(selectedId) : undefined;
  const tabStopId = focusedId && layout.nodes.has(focusedId) ? focusedId : selected?.node.id ?? snapshot.rootId;

  function rememberViewport() {
    const container = viewport.current;
    if (!container) return;
    previousViewport.current = { x: container.scrollLeft, y: container.scrollTop, zoom, selectedId };
  }

  useLayoutEffect(() => {
    if (restoredViewport) viewport.current?.scrollTo(restoredViewport.x, restoredViewport.y);
  }, [restoredViewport]);

  useLayoutEffect(() => {
    const destination = scrollAfterZoom.current;
    if (!destination) return;
    viewport.current?.scrollTo(destination.x, destination.y);
    scrollAfterZoom.current = null;
    rememberViewport();
  }, [zoom]);

  const selectedX = selected?.x;
  const selectedY = selected?.y;
  useLayoutEffect(() => {
    const restoredSelection = centeredSelection.current;
    centeredSelection.current = undefined;
    const container = viewport.current;
    if (!container || restoredSelection === selectedId || selectedX == null || selectedY == null) return;
    const left = selectedX * zoom;
    const top = selectedY * zoom;
    const right = left + MAP_NODE_WIDTH * zoom;
    const bottom = top + MAP_NODE_HEIGHT * zoom;
    if (left < container.scrollLeft || right > container.scrollLeft + container.clientWidth ||
        top < container.scrollTop || bottom > container.scrollTop + container.clientHeight) {
      container.scrollTo((left + right - container.clientWidth) / 2, (top + bottom - container.clientHeight) / 2);
    }
  }, [selectedId, selectedX, selectedY]); // Explicit zoom, pan and fit can move away from the selection.

  function moveTo(scale: number, x: number, y: number) {
    const container = viewport.current;
    if (!container) return;
    const position = { x: x * scale - container.clientWidth / 2, y: y * scale - container.clientHeight / 2 };
    if (scale === zoom) {
      container.scrollTo(position.x, position.y);
      rememberViewport();
    } else {
      scrollAfterZoom.current = position;
      setZoom(scale);
    }
  }

  function zoomBy(factor: number) {
    const container = viewport.current;
    if (!container) return;
    const fitScale = Math.min(container.clientWidth / layout.width, container.clientHeight / layout.height);
    const minZoom = Math.min(0.08, fitScale);
    moveTo(
      Math.min(2, Math.max(minZoom, zoom * factor)),
      (container.scrollLeft + container.clientWidth / 2) / zoom,
      (container.scrollTop + container.clientHeight / 2) / zoom,
    );
  }

  function fit() {
    const container = viewport.current;
    if (!container) return;
    const scale = Math.min(1, container.clientWidth / layout.width, container.clientHeight / layout.height);
    moveTo(scale, layout.width / 2, layout.height / 2);
  }

  function focusSelected() {
    if (!selected) return;
    nodeButtons.current.get(selected.node.id)?.focus({ preventScroll: true });
    moveTo(Math.max(1, zoom), selected.x + MAP_NODE_WIDTH / 2, selected.y + MAP_NODE_HEIGHT / 2);
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse" || event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    const container = event.currentTarget;
    pan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: container.scrollLeft, top: container.scrollTop };
    container.setPointerCapture(event.pointerId);
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const origin = pan.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    event.currentTarget.scrollTo(origin.left + origin.x - event.clientX, origin.top + origin.y - event.clientY);
  }

  function stopPan(event: PointerEvent<HTMLDivElement>) {
    if (pan.current?.pointerId === event.pointerId) pan.current = null;
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, node: TopologyNode) {
    let destination: string | undefined;
    const parent = node.parentId ? layout.nodes.get(node.parentId)?.node : undefined;
    if (event.key === "ArrowLeft") destination = parent?.id;
    else if (event.key === "ArrowRight") destination = node.children.find((id) => layout.nodes.has(id));
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const siblings = parent?.children.filter((id) => layout.nodes.has(id)) ?? [];
      if (event.key === "Home") destination = siblings[0];
      else if (event.key === "End") destination = siblings.at(-1);
      else destination = siblings[siblings.indexOf(node.id) + (event.key === "ArrowDown" ? 1 : -1)];
    } else return;
    event.preventDefault();
    if (destination) nodeButtons.current.get(destination)?.focus();
  }

  return (
    <section aria-label="Network map" className="min-w-0 overflow-hidden rounded-xl border border-border/60 bg-card/40">
      <div className="flex flex-wrap items-center gap-1 border-b border-border/60 px-3 py-2" role="group" aria-label="Map controls">
        <Button variant="outline" size="tool" onClick={() => zoomBy(0.8)}>Zoom out</Button>
        <Button variant="outline" size="tool" onClick={() => zoomBy(1.25)}>Zoom in</Button>
        <Button variant="outline" size="tool" onClick={fit}>Fit map</Button>
        <Button variant="outline" size="tool" disabled={!selected} onClick={focusSelected}>Focus selected</Button>
        <output aria-label="Map zoom" className="px-2 text-xs tabular-nums text-muted-foreground">
          {zoom < 0.1 ? (zoom * 100).toFixed(1) : Math.round(zoom * 100)}%
        </output>
      </div>
      <ul aria-label="Map link styles" className="flex flex-wrap gap-x-4 gap-y-1 px-3 py-2 text-xs text-muted-foreground">
        {Object.values(EDGE_STYLES).map(({ label, dash }) => (
          <li key={label} className="flex items-center gap-1.5">
            <svg aria-hidden="true" className="h-2 w-7">
              <line x1="1" y1="4" x2="27" y2="4" stroke="currentColor" strokeWidth="2" strokeDasharray={dash} strokeLinecap="round" />
            </svg>
            {label}
          </li>
        ))}
      </ul>
      <p id={helpId} className="sr-only">
        On a node, use Left to go to its parent, Right to go to its first child, and Up or Down to move
        between siblings. Home and End go to the first and last sibling. Press Enter to inspect.
      </p>
      <div
        ref={viewport}
        tabIndex={0}
        role="region"
        aria-label="Scrollable network diagram"
        data-map-viewport
        aria-describedby={helpId}
        className="h-[min(55vh,32rem)] min-h-56 cursor-grab overflow-auto overscroll-contain bg-background/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:cursor-grabbing"
        onScroll={rememberViewport}
        onPointerDown={startPan}
        onPointerMove={drag}
        onPointerUp={stopPan}
        onPointerCancel={stopPan}
        onLostPointerCapture={stopPan}
      >
        <div className="relative overflow-clip" style={{ width: layout.width * zoom, height: layout.height * zoom }}>
          <div className="absolute origin-top-left" style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
            <svg
              aria-hidden="true"
              width={layout.width}
              height={layout.height}
              className="pointer-events-none absolute inset-0 text-muted-foreground"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              {edgePaths}
            </svg>
            {[...layout.nodes.values()].map(({ node, x, y }) => {
              const Icon = topologyIcon(node);
              const caption = topologyCaption(node);
              const link = linkLabel(node);
              const isSelected = selectedId === node.id;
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
                  aria-pressed={node.kind === "group" ? undefined : isSelected}
                  aria-label={[node.label, caption, link].filter(Boolean).join(", ")}
                  className={cn(
                    "absolute flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-3 text-left shadow-xs hover:bg-accent focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                    node.kind === "group" && "border-dashed",
                    isSelected && "border-ring bg-accent ring-1 ring-ring",
                  )}
                  // The positioning and minimum size also apply when Chromium skips offscreen contents.
                  style={{ left: x, top: y, width: MAP_NODE_WIDTH, minHeight: MAP_NODE_HEIGHT, contentVisibility: "auto" }}
                  onClick={(event) => {
                    if (node.kind === "group") {
                      const child = node.children.find((id) => layout.nodes.has(id));
                      if (child) nodeButtons.current.get(child)?.focus();
                    } else onInspect(node.id, event.currentTarget);
                  }}
                  onPointerEnter={(event) => {
                    if (event.pointerType !== "touch") onPreview(node.id, event.currentTarget, "pointer");
                  }}
                  onPointerLeave={(event) => {
                    if (event.pointerType !== "touch") onPreviewLeave(node.id, "pointer");
                  }}
                  onFocus={(event) => {
                    setFocusedId(node.id);
                    onPreview(node.id, event.currentTarget, "focus");
                  }}
                  onBlur={() => onPreviewLeave(node.id, "focus")}
                  onKeyDown={(event) => navigate(event, node)}
                >
                  <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{node.label}</span>
                    {caption && <span className="block truncate text-xs text-muted-foreground">{caption}</span>}
                    {link && <span className="block truncate text-xs text-muted-foreground">{link}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

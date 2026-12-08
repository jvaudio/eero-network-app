import { LayoutGrid, ListTree, Network, Search, Waypoints } from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { PageProps } from "~/app/routes";
import { Link, pathFor } from "~/app/router";
import { onSessionEnded } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Segmented } from "~/components/ui/segmented";
import { useHelp } from "~/features/help/guidance";
import { useTopBarUpdated } from "~/features/shell/TopBar";
import { cn } from "~/lib/utils";
import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import type { EeroPort } from "../../../../core/model";
import { NetworkConnectionHistory } from "./NetworkConnectionHistory";
import { NetworkDetails, NetworkPreview } from "./NetworkDetails";
import { NetworkMap, type NetworkMapHighlight, type NetworkMapViewport } from "./NetworkMap";
import { NetworkMapOverview } from "./NetworkMapOverview";
import { NetworkPortFeeds } from "./NetworkPortFeeds";
import { NetworkTree } from "./NetworkTree";
import { type ClientFilter, filterTopology } from "./networkFilter";
import { wiredLinkFor, type NetworkPorts, type WiredLink } from "./networkLinkHealth";
import { useNetworkTopology } from "./useNetworkTopology";

const VIEWS = [
  { value: "map", label: "Map", icon: Waypoints },
  { value: "topology", label: "Topology", icon: Network },
  { value: "groups", label: "Groups", icon: LayoutGrid },
  { value: "tree", label: "Tree", icon: ListTree },
] as const;

const FILTERS: [ClientFilter, string][] = [
  ["all", "All clients"], ["connected", "Connected"], ["offline", "Offline"], ["guest", "Guest"],
  ["wired", "Wired"], ["2.4", "2.4 GHz"], ["5", "5 GHz"], ["6", "6 GHz"],
];

type ViewState = { collapsed: ReadonlySet<string>; selectedId: string | null; detailsId: string | null };
const defaultView: ViewState = { collapsed: new Set(), selectedId: null, detailsId: null };
const sessionViews = new Map<string, ViewState>();
onSessionEnded(() => sessionViews.clear());

type PreviewSource = "pointer" | "focus";
type Preview = { id: string; anchor: HTMLElement; source: PreviewSource };

const feedLabels = { network: "Network", eeros: "Eeros", devices: "Clients", profiles: "Profiles", usage: "Usage" } as const;

function entityOnly(node: TopologyNode | undefined) {
  return node && node.kind !== "group" ? node : null;
}

function ancestorPath(snapshot: NetworkTopologySnapshot, id: string, stopAtGatewayOrGroup = false): string[] {
  const path: string[] = [];
  let node: TopologyNode | undefined = snapshot.nodes.get(id);
  while (node) {
    path.push(node.id);
    if (stopAtGatewayOrGroup && (node.kind === "group" || (node.kind === "eero" && node.eero.isGateway))) break;
    node = node.parentId ? snapshot.nodes.get(node.parentId) : undefined;
  }
  return path;
}

function downstreamNodes(snapshot: NetworkTopologySnapshot, eeroId: string): string[] {
  const ids = [eeroId];
  for (const id of ids) ids.push(...(snapshot.nodes.get(id)?.children ?? []));
  return ids;
}

function mapHighlight(snapshot: NetworkTopologySnapshot, node: TopologyNode): NetworkMapHighlight {
  return node.kind === "eero" ? { mode: "branch", nodes: downstreamNodes(snapshot, node.id) }
    : { mode: "path", nodes: ancestorPath(snapshot, node.id, true) };
}

export function NetworkPage(_props: PageProps) {
  const { snapshot, error } = useNetworkTopology();
  useTopBarUpdated(snapshot?.freshness.devices?.fetchedAt ?? null);
  if (!snapshot) return <p className="py-6 text-sm text-muted-foreground" role="status">{error ?? "Loading network…"}</p>;
  return <NetworkWorkspace key={snapshot.networkId} snapshot={snapshot} />;
}

function NetworkWorkspace({ snapshot }: { snapshot: NetworkTopologySnapshot }) {
  const [view, setView] = useState<(typeof VIEWS)[number]["value"]>("map");
  const graphView = view === "map" || view === "topology";
  const [historyClient, setHistoryClient] = useState<Extract<TopologyNode, { kind: "device" }> | null>(null);
  const [ports, setPorts] = useState<NetworkPorts>(() => new Map());
  const onPortRead = useCallback((eeroId: string, value: readonly EeroPort[] | undefined) => {
    setPorts((current) => {
      if (current.get(eeroId) === value) return current;
      const next = new Map(current);
      if (value) next.set(eeroId, value);
      else next.delete(eeroId);
      return next;
    });
  }, []);
  const wiredLinks = useMemo(() => {
    const links = new Map<string, WiredLink>();
    for (const node of snapshot.nodes.values()) {
      const link = wiredLinkFor(node, snapshot, ports);
      if (link) links.set(node.id, link);
    }
    return links;
  }, [snapshot, ports]);
  const previousMapViewport = useRef<NetworkMapViewport | null>(null);
  const previousTopologyViewport = useRef<NetworkMapViewport | null>(null);
  const [stored, setStored] = useState(() => sessionViews.get(snapshot.networkId) ?? defaultView);
  const [search, setSearch] = useState("");
  const [clientFilter, setClientFilter] = useState<ClientFilter>("all");
  const [preview, setPreview] = useState<Preview | null>(null);
  const previewSources = useRef<Partial<Record<PreviewSource, Preview>>>({});
  const hoveredPreview = useRef(false);
  const suppressPointerUntil = useRef(0);
  const tooltipTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restoringFocus = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const graphRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tooltipId = useId();
  const pendingPanelFocus = useRef(false);
  const returningFromHistory = useRef(false);
  const returnPath = useRef<string[]>([]);
  const deferredSearch = useDeferredValue(search);
  const includedIds = useMemo(() => filterTopology(snapshot, deferredSearch, clientFilter), [snapshot, deferredSearch, clientFilter]);
  const selected = entityOnly(stored.selectedId ? snapshot.nodes.get(stored.selectedId) : undefined);
  const selectedPath = useMemo(() => selected ? ancestorPath(snapshot, selected.id) : [], [snapshot, selected]);
  const details = entityOnly(stored.detailsId ? snapshot.nodes.get(stored.detailsId) : undefined);
  const detailsPath = useMemo(() => details === selected ? selectedPath : details ? ancestorPath(snapshot, details.id) : [],
    [snapshot, details, selected, selectedPath]);
  const mapSelection = useMemo(() => graphView && selected ? mapHighlight(snapshot, selected) : null,
    [snapshot, graphView, selected]);
  const previewNode = entityOnly(preview ? snapshot.nodes.get(preview.id) : undefined);
  const mapPreview = useMemo<NetworkMapHighlight | null>(() => {
    if (!graphView || !preview?.anchor.isConnected || !previewNode || (includedIds && !includedIds.has(previewNode.id))) return null;
    const highlight = mapHighlight(snapshot, previewNode);
    return highlight.mode === "branch" || highlight.nodes.length > 1 ? highlight : null;
  }, [snapshot, includedIds, preview, previewNode, graphView]);
  const inventoryLoading = snapshot.freshness.eeros?.state === "loading" || snapshot.freshness.devices?.state === "loading";

  const closePreview = useCallback(() => {
    clearTimeout(tooltipTimer.current);
    previewSources.current = {};
    hoveredPreview.current = false;
    // A tooltip disappearing under the pointer can produce a new pointerenter
    // on the row it covered, even when the pointer did not move.
    suppressPointerUntil.current = performance.now() + 200;
    setPreview(null);
  }, []);

  const closeHistory = useCallback(() => {
    returningFromHistory.current = true;
    setHistoryClient(null);
  }, []);

  const openHistory = (client: Extract<TopologyNode, { kind: "device" }>) => {
    closePreview();
    setHistoryClient(client);
  };

  useLayoutEffect(() => {
    if (historyClient || !returningFromHistory.current) return;
    returningFromHistory.current = false;
    const trigger = graphRef.current?.querySelector<HTMLButtonElement>("[data-open-connection-history]:not(:disabled)");
    (trigger ?? searchRef.current)?.focus({ preventScroll: true });
  }, [historyClient]);

  useEffect(() => () => clearTimeout(tooltipTimer.current), []);
  useLayoutEffect(() => {
    sessionViews.set(snapshot.networkId, stored);
  }, [snapshot.networkId, stored]);

  const restoreFocus = useCallback(() => {
    const rows = [...(graphRef.current?.querySelectorAll<HTMLElement>("[data-topology-node]") ?? [])];
    let target = returnPath.current.map((id) => rows.find((row) => row.dataset.topologyNode === id)).find(Boolean)
      ?? rows.find((row) => row.tabIndex === 0) ?? searchRef.current;
    const map = graphRef.current?.querySelector<HTMLElement>("[data-map-viewport]");
    if (map && target && map.contains(target)) {
      const node = target.getBoundingClientRect();
      const viewport = map.getBoundingClientRect();
      if (node.bottom <= viewport.top || node.top >= viewport.bottom || node.right <= viewport.left || node.left >= viewport.right) target = map;
    }
    restoringFocus.current = true;
    target?.focus({ preventScroll: Boolean(map) });
    restoringFocus.current = false;
  }, []);

  useLayoutEffect(() => {
    if (selectedPath.length) returnPath.current = selectedPath;
    if (details && pendingPanelFocus.current) {
      pendingPanelFocus.current = false;
      closeRef.current?.focus({ preventScroll: graphView });
    }
  }, [selectedPath, details, graphView]);

  useLayoutEffect(() => {
    const missingSelection = stored.selectedId !== null && !selected;
    const missingDetails = stored.detailsId !== null && !details;
    if (inventoryLoading || (!missingSelection && !missingDetails)) return;
    if (returnPath.current.length) restoreFocus();
    setStored((state) => ({ ...state,
      selectedId: missingSelection ? null : state.selectedId,
      detailsId: missingDetails ? null : state.detailsId,
    }));
  }, [stored.selectedId, stored.detailsId, selected, details, inventoryLoading, restoreFocus]);

  const clearSelection = useCallback(() => {
    closePreview();
    setStored((state) => state.selectedId === null && state.detailsId === null ? state : { ...state, selectedId: null, detailsId: null });
  }, [closePreview]);

  const closeDetails = useCallback(() => {
    if (graphView && (selected?.kind === "eero" || selected?.kind === "device")) {
      closePreview();
      setStored((state) => ({ ...state, detailsId: null }));
    } else clearSelection();
    restoreFocus();
  }, [graphView, selected, closePreview, clearSelection, restoreFocus]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (historyClient) closeHistory();
      else if (preview && previewNode) closePreview();
      else if (details) closeDetails();
      else if (selected) {
        clearSelection();
        restoreFocus();
      } else return;
      // Let controls such as the command palette handle their own Escape first.
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [historyClient, preview, previewNode, selected, details, closeHistory, closePreview, closeDetails, clearSelection, restoreFocus]);

  const onPin = (id: string) => {
    closePreview();
    setStored((state) => ({ ...state, selectedId: id, detailsId: null }));
  };

  const onInspect = (id: string) => {
    closePreview();
    if (details?.id === id && selected?.id === id) closeRef.current?.focus({ preventScroll: graphView });
    else {
      pendingPanelFocus.current = true;
      setStored((state) => ({ ...state, selectedId: id, detailsId: id }));
    }
  };

  const onToggle = (id: string) => {
    setStored((state) => {
      const collapsed = new Set(state.collapsed);
      if (collapsed.has(id)) collapsed.delete(id);
      else collapsed.add(id);
      return { ...state, collapsed };
    });
  };

  const onPreview = (id: string, anchor: HTMLElement, source: PreviewSource) => {
    if (source === "pointer" && performance.now() < suppressPointerUntil.current) return;
    const node = entityOnly(snapshot.nodes.get(id));
    if (restoringFocus.current || !node || selected?.id === id) return;
    clearTimeout(tooltipTimer.current);
    const next = { id, anchor, source };
    previewSources.current[source] = next;
    setPreview(next);
  };

  const settlePreview = () => {
    clearTimeout(tooltipTimer.current);
    tooltipTimer.current = setTimeout(() => {
      if (hoveredPreview.current) return;
      const sources = previewSources.current;
      setPreview((current) => {
        if (current && sources[current.source] === current && current.anchor.isConnected) return current;
        const next = sources.pointer ?? sources.focus;
        return next?.anchor.isConnected ? next : null;
      });
    }, 160);
  };

  const onPreviewLeave = (id: string, source: PreviewSource) => {
    if (previewSources.current[source]?.id === id) delete previewSources.current[source];
    settlePreview();
  };

  const freshness = Object.entries(snapshot.freshness);
  const problemFeeds = freshness.filter(([, feed]) => feed.state === "stale" || feed.state === "unavailable");
  const clients = useMemo(() => [...snapshot.nodes.values()].filter((node) => node.kind === "device"), [snapshot]);
  const shownClients = includedIds === null ? clients.length : clients.filter((node) => includedIds.has(node.id)).length;

  const graphProps = { snapshot, includedIds, selectedId: selected?.id ?? null, onInspect, onPreview, onPreviewLeave };
  const help = useHelp();
  const detailsPanel = details && !help.open ? <NetworkDetails node={details} snapshot={snapshot} wiredLink={wiredLinks.get(details.id)}
    path={detailsPath} onClose={closeDetails} closeRef={closeRef} overlay={graphView}
    onOpenHistory={graphView && details.kind === "device" ? () => openHistory(details) : undefined} /> : null;
  return (
    <div data-fill-network-pane={graphView ? "" : undefined}
      className={graphView ? "flex min-h-0 flex-1 flex-col gap-4" : "space-y-4"}>
      <NetworkPortFeeds snapshot={snapshot} onRead={onPortRead} />
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="wrap-anywhere text-xl font-semibold tracking-tight">{snapshot.nodes.get(snapshot.rootId)?.label}</h1>
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {inventoryLoading ? "Loading inventory…" : `${includedIds ? `${shownClients} of ` : ""}${clients.length} ${clients.length === 1 ? "client" : "clients"}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view !== "tree" && (
            <Button variant="outline" render={<Link to={pathFor("signal", { section: "surveys" })} />}>
              Floor-plan surveys
            </Button>
          )}
          {!historyClient && <Segmented aria-label="Topology view" value={view} options={VIEWS} size="md" onValueChange={(next) => {
            closePreview();
            setView(next);
          }} />}
        </div>
      </div>

      {historyClient && <NetworkConnectionHistory key={historyClient.id} client={historyClient} snapshot={snapshot} onClose={closeHistory} />}
      <div hidden={!!historyClient} className={cn("shrink-0 flex-wrap items-center gap-2", !historyClient && "flex")}>
        <div className="relative min-w-56 flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute start-2.5 top-2.5 size-4 text-muted-foreground" />
          <input ref={searchRef} type="search" aria-label="Search topology" placeholder="Search names, locations, profiles or addresses"
            className="h-9 w-full rounded-md border border-input bg-background ps-8 pe-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
            value={search} onChange={(event) => { closePreview(); setSearch(event.target.value); }} />
        </div>
        <select aria-label="Filter clients" value={clientFilter}
          className="h-9 min-w-29 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onChange={(event) => { closePreview(); setClientFilter(event.target.value as ClientFilter); }}>
          {FILTERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>

      {problemFeeds.length > 0 && (
        <div className="shrink-0 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs" role="status">
          {problemFeeds.map(([name, feed]) => (
            <div key={name} title={feed.error ?? undefined}>
              {feedLabels[name as keyof typeof feedLabels]} {feed.state === "stale" ? "may be out of date" : "unavailable"}
              {feed.fetchedAt !== null && <span className="text-muted-foreground"> · last read {new Date(feed.fetchedAt).toLocaleTimeString()}</span>}
            </div>
          ))}
        </div>
      )}

      <div hidden={!!historyClient} className={historyClient ? undefined : graphView ? "flex min-h-0 flex-1 flex-col"
        : details ? "grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]" : undefined}>
        <div ref={graphRef} className={cn("min-w-0", graphView && "relative flex min-h-0 flex-1 flex-col self-stretch")}>
          {includedIds?.size === 0 ? (
            <div className="space-y-2 rounded-xl border border-border bg-card/40 p-6 text-sm">
              <p>{inventoryLoading ? "Loading inventory…" : "No topology nodes match."}</p>
              {!inventoryLoading && (
                <Button variant="outline" size="sm" onClick={() => { setSearch(""); setClientFilter("all"); searchRef.current?.focus(); }}>Clear filters</Button>
              )}
            </div>
          ) : graphView ? <NetworkMap key={view} {...graphProps} variant={view} wiredLinks={wiredLinks} preview={mapPreview}
            selection={mapSelection} detailsOverlay={detailsPanel} onPin={onPin}
            onOpenHistory={selected?.kind === "device" && (!includedIds || includedIds.has(selected.id)) ? () => openHistory(selected) : undefined}
            onClearSelection={clearSelection} previousViewport={view === "topology" ? previousTopologyViewport : previousMapViewport} />
            : view === "tree" ? <NetworkTree {...graphProps} collapsedIds={stored.collapsed} onToggle={onToggle} />
              : <NetworkMapOverview {...graphProps} inventoryLoading={inventoryLoading} />}
          {graphView && includedIds?.size === 0 && detailsPanel}
        </div>
        {!graphView && detailsPanel}
      </div>
      {preview && previewNode && previewNode.id !== selected?.id && preview.anchor.isConnected && (
        <NetworkPreview node={previewNode} snapshot={snapshot} wiredLink={wiredLinks.get(previewNode.id)} anchor={preview.anchor} tooltipId={tooltipId}
          onEnter={() => { hoveredPreview.current = true; clearTimeout(tooltipTimer.current); }}
          onLeave={() => { hoveredPreview.current = false; settlePreview(); }} />
      )}
    </div>
  );
}

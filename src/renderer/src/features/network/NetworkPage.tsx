import { ListTree, Search, Waypoints } from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { PageProps } from "~/app/routes";
import { Link, pathFor } from "~/app/router";
import { onSessionEnded } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Segmented } from "~/components/ui/segmented";
import { useTopBarUpdated } from "~/features/shell/TopBar";
import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { NetworkDetails, NetworkPreview } from "./NetworkDetails";
import { NetworkMap, type NetworkMapViewport } from "./NetworkMap";
import { NetworkTree } from "./NetworkTree";
import { type ClientFilter, filterTopology } from "./networkFilter";
import { useNetworkTopology } from "./useNetworkTopology";

const VIEWS = [
  { value: "tree", label: "Tree", icon: ListTree },
  { value: "map", label: "Map", icon: Waypoints },
] as const;

const FILTERS: [ClientFilter, string][] = [
  ["all", "All clients"], ["connected", "Connected"], ["offline", "Offline"], ["guest", "Guest"],
  ["wired", "Wired"], ["2.4", "2.4 GHz"], ["5", "5 GHz"], ["6", "6 GHz"],
];

type ViewState = { collapsed: ReadonlySet<string>; selectedId: string | null };
const defaultView: ViewState = { collapsed: new Set(), selectedId: null };
const sessionViews = new Map<string, ViewState>();
onSessionEnded(() => sessionViews.clear());

type PreviewSource = "pointer" | "focus";
type Preview = { id: string; anchor: HTMLElement; source: PreviewSource };

const feedLabels = { network: "Network", eeros: "Eeros", devices: "Clients", profiles: "Profiles", usage: "Usage" } as const;

function entityOnly(node: TopologyNode | undefined) {
  return node && node.kind !== "group" ? node : null;
}

function ancestorPath(snapshot: NetworkTopologySnapshot, id: string): string[] {
  const path: string[] = [];
  let node: TopologyNode | undefined = snapshot.nodes.get(id);
  while (node) {
    path.push(node.id);
    node = node.parentId ? snapshot.nodes.get(node.parentId) : undefined;
  }
  return path;
}

export function NetworkPage(_props: PageProps) {
  const { snapshot, error } = useNetworkTopology();
  useTopBarUpdated(snapshot?.freshness.devices?.fetchedAt ?? null);
  if (!snapshot) return <p className="py-6 text-sm text-muted-foreground" role="status">{error ?? "Loading network…"}</p>;
  return <NetworkWorkspace key={snapshot.networkId} snapshot={snapshot} />;
}

function NetworkWorkspace({ snapshot }: { snapshot: NetworkTopologySnapshot }) {
  const [view, setView] = useState<(typeof VIEWS)[number]["value"]>("tree");
  const [mapWidth, setMapWidth] = useState(0);
  const previousMapViewport = useRef<NetworkMapViewport | null>(null);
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
  const returnPath = useRef<string[]>([]);
  const deferredSearch = useDeferredValue(search);
  const includedIds = useMemo(() => filterTopology(snapshot, deferredSearch, clientFilter), [snapshot, deferredSearch, clientFilter]);
  const selected = entityOnly(stored.selectedId ? snapshot.nodes.get(stored.selectedId) : undefined);
  const previewNode = entityOnly(preview ? snapshot.nodes.get(preview.id) : undefined);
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

  useEffect(() => () => clearTimeout(tooltipTimer.current), []);
  useLayoutEffect(() => {
    sessionViews.set(snapshot.networkId, stored);
  }, [snapshot.networkId, stored]);

  const restoreFocus = useCallback(() => {
    const rows = [...(graphRef.current?.querySelectorAll<HTMLElement>("[data-topology-node]") ?? [])];
    const target = returnPath.current.map((id) => rows.find((row) => row.dataset.topologyNode === id)).find(Boolean)
      ?? rows.find((row) => row.tabIndex === 0) ?? searchRef.current;
    restoringFocus.current = true;
    target?.focus();
    restoringFocus.current = false;
  }, []);

  useLayoutEffect(() => {
    if (!selected) return;
    returnPath.current = ancestorPath(snapshot, selected.id);
    if (pendingPanelFocus.current) {
      pendingPanelFocus.current = false;
      closeRef.current?.focus();
    }
  }, [selected, snapshot]);

  useLayoutEffect(() => {
    if (stored.selectedId && !selected && !inventoryLoading) {
      if (returnPath.current.length) restoreFocus();
      setStored((state) => ({ ...state, selectedId: null }));
    }
  }, [stored.selectedId, selected, inventoryLoading, restoreFocus]);

  const closeDetails = useCallback(() => {
    closePreview();
    setStored((state) => ({ ...state, selectedId: null }));
    restoreFocus();
  }, [closePreview, restoreFocus]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (preview && previewNode) closePreview();
      else if (selected) closeDetails();
      else return;
      // Let controls such as the command palette handle their own Escape first.
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview, previewNode, selected, closePreview, closeDetails]);

  const onInspect = (id: string) => {
    closePreview();
    if (selected?.id === id) closeRef.current?.focus();
    else {
      pendingPanelFocus.current = true;
      setStored((state) => ({ ...state, selectedId: id }));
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
    if (restoringFocus.current || selected?.id === id || !entityOnly(snapshot.nodes.get(id))) return;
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
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="wrap-anywhere text-xl font-semibold tracking-tight">{snapshot.nodes.get(snapshot.rootId)?.label}</h1>
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {inventoryLoading ? "Loading inventory…" : `${includedIds ? `${shownClients} of ` : ""}${clients.length} ${clients.length === 1 ? "client" : "clients"}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view === "map" && (
            <Button variant="outline" render={<Link to={pathFor("signal", { section: "surveys" })} />}>
              Floor-plan surveys
            </Button>
          )}
          <Segmented aria-label="Topology view" value={view} options={VIEWS} size="md" onValueChange={(next) => {
            closePreview();
            if (next === "map" && graphRef.current) setMapWidth(graphRef.current.clientWidth - 2);
            setView(next);
          }} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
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
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs" role="status">
          {problemFeeds.map(([name, feed]) => (
            <div key={name} title={feed.error ?? undefined}>
              {feedLabels[name as keyof typeof feedLabels]} {feed.state === "stale" ? "may be out of date" : "unavailable"}
              {feed.fetchedAt !== null && <span className="text-muted-foreground"> · last read {new Date(feed.fetchedAt).toLocaleTimeString()}</span>}
            </div>
          ))}
        </div>
      )}

      <div className={selected ? "grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]" : ""}>
        <div ref={graphRef} className="min-w-0">
          {includedIds?.size === 0 ? (
            <div className="space-y-2 rounded-xl border border-border bg-card/40 p-6 text-sm">
              <p>{inventoryLoading ? "Loading inventory…" : "No topology nodes match."}</p>
              {!inventoryLoading && (
                <Button variant="outline" size="sm" onClick={() => { setSearch(""); setClientFilter("all"); searchRef.current?.focus(); }}>Clear filters</Button>
              )}
            </div>
          ) : view === "tree" ? <NetworkTree {...graphProps} collapsedIds={stored.collapsed} onToggle={onToggle} /> : <NetworkMap {...graphProps} initialWidth={mapWidth} previousViewport={previousMapViewport} />}
        </div>
        {selected && <NetworkDetails node={selected} snapshot={snapshot} onClose={closeDetails} closeRef={closeRef} />}
      </div>
      {preview && previewNode && preview.anchor.isConnected && (
        <NetworkPreview node={previewNode} snapshot={snapshot} anchor={preview.anchor} tooltipId={tooltipId}
          onEnter={() => { hoveredPreview.current = true; clearTimeout(tooltipTimer.current); }}
          onLeave={() => { hoveredPreview.current = false; settlePreview(); }} />
      )}
    </div>
  );
}

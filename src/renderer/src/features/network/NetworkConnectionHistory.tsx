import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Link, pathFor } from "~/app/router";
import { useQuery } from "~/app/useCommand";
import { bandLabel } from "~/components/ui/band-badge";
import { Button } from "~/components/ui/button";
import { formatMbps } from "../../../../core/format";
import type { DeviceAssociationTimeline } from "../../../../core/commands/survey";
import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import type { AssociationTimelineEntry } from "../../../../core/rf/roaming";
import { NetworkMap, type NetworkMapViewport } from "./NetworkMap";
import { historicalClientPath } from "./networkHistory";
import type { WiredLink } from "./networkLinkHealth";

const emptyEntries: AssociationTimelineEntry[] = [];
const selectStyle = "h-8 max-w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-2 focus-visible:outline-ring";

function entryKey(entry: AssociationTimelineEntry) {
  if (entry.kind === "sample") return `sample:${entry.sample.atMs}`;
  return `gap:${entry.startMs}:${entry.endMs}:${entry.reason}:${entry.reason === "collection-failed" ? entry.collectionReason : ""}:${entry.provenance.join(",")}`;
}

const eventNames = { roam: "Wi-Fi association changed", offline: "Went offline", reconnect: "Reconnected", gap: "Collection gap" };

export function NetworkConnectionHistory({ client, snapshot, onClose }: {
  client: Extract<TopologyNode, { kind: "device" }>;
  snapshot: NetworkTopologySnapshot;
  onClose: () => void;
}) {
  const [range, setRange] = useState<"day" | "week">("day");
  const [position, setPosition] = useState<string | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const viewport = useRef<NetworkMapViewport | null>(null);
  const { data, error } = useQuery<DeviceAssociationTimeline>("device.association.timeline", {
    networkId: snapshot.networkId, device: client.entityId, range,
  }, { holdPage: false, poll: true });
  const entries = error ? emptyEntries : data?.entries ?? emptyEntries;
  const indexes = useMemo(() => new Map(entries.map((entry, index) => [entryKey(entry), index])), [entries]);
  const jumps = useMemo(() => {
    const options = new Map<string, { label: string; at: number }>();
    if (!error) for (const event of data?.events.toReversed() ?? []) {
      const key = event.kind === "gap" ? entryKey(event) : `sample:${event.endMs}`;
      if (indexes.has(key)) options.set(key, { label: eventNames[event.kind], at: event.endMs });
      if (options.size === 50) break;
    }
    return options;
  }, [data, error, indexes]);
  const index = position === null ? entries.length - 1 : indexes.get(position) ?? entries.length - 1;
  const entry = entries[index];
  const sample = entry?.kind === "sample" ? entry.sample : null;
  const topology = useMemo(() => entry ? historicalClientPath(snapshot, client, entry) : null, [snapshot, client, entry]);
  const wiredLinks = useMemo(() => new Map<string, WiredLink>(sample?.band === "wired" && topology?.attachment
    ? [[client.id, { state: "connected", speedMbps: null, supportedMbps: null }]] : []), [sample, topology, client.id]);
  const timestamp = useMemo(() => new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
  }), []);

  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);

  function moveTo(index: number) {
    const next = entries[index];
    if (next) setPosition(entryKey(next));
  }

  return (
    <section aria-label="Client connection history" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button ref={back} variant="outline" size="sm" onClick={onClose}><ArrowLeft />Live map</Button>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">Connection history</h2>
            <p className="wrap-anywhere text-xs text-muted-foreground">{client.label}</p>
          </div>
        </div>
        <select aria-label="History range" className={selectStyle} value={range}
          onChange={(event) => { setRange(event.target.value === "week" ? "week" : "day"); setPosition(null); }}>
          <option value="day">Last 24 hours</option>
          <option value="week">Last 7 days</option>
        </select>
      </div>
      <div className="shrink-0 space-y-2 rounded-lg border border-border/60 bg-card/40 px-3 py-2.5 text-xs">
        {entry ? <>
          <div role="group" aria-label="Connection timeline" className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="icon-sm" aria-label="Previous timeline entry" disabled={index === 0}
              onClick={() => moveTo(index - 1)}><ChevronLeft /></Button>
            <label className="flex min-w-32 flex-1 items-center gap-2">
              <span className="sr-only">Timeline entry</span>
              <input type="range" className="h-5 w-full min-w-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring"
                min={0} max={Math.max(0, entries.length - 1)} value={index} disabled={entries.length < 2}
                aria-valuetext={entry.kind === "sample" ? `Recorded at ${timestamp.format(entry.sample.atMs)}`
                  : `Collection gap ending ${timestamp.format(entry.endMs)}`}
                onChange={(event) => moveTo(event.currentTarget.valueAsNumber)} />
            </label>
            <Button variant="outline" size="icon-sm" aria-label="Next timeline entry" disabled={index >= entries.length - 1}
              onClick={() => moveTo(index + 1)}><ChevronRight /></Button>
            <span className="text-muted-foreground tabular-nums">{index + 1} of {entries.length}</span>
            {jumps.size > 0 && <select aria-label="Jump to recent change" className={selectStyle}
              value={jumps.has(entryKey(entry)) ? entryKey(entry) : ""} onChange={(event) => setPosition(event.target.value || null)}>
              <option value="">Jump to a change</option>
              {[...jumps].map(([key, { label, at }]) => <option key={key} value={key}>{label} · {timestamp.format(at)}</option>)}
            </select>}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1" role="status">
            {entry.kind === "gap" ? <>
              <span className="font-medium">Collection gap</span>
              <span className="tabular-nums text-muted-foreground">{entry.startMs === null
                ? `Through ${timestamp.format(entry.endMs)}` : `${timestamp.format(entry.startMs)} to ${timestamp.format(entry.endMs)}`}</span>
              <span>Client path unknown during this interval.</span>
            </> : <>
              <time className="font-medium tabular-nums" dateTime={new Date(entry.sample.atMs).toISOString()}>{timestamp.format(entry.sample.atMs)}</time>
              <span>{entry.sample.status === "offline" ? "Client reported offline" : topology?.attachment
                ? `Connected to ${topology.attachment}` : entry.sample.apId ? "Recorded eero unavailable on the current map" : "Connected eero unreported"}</span>
              {entry.sample.band && <span>{bandLabel(entry.sample.band)}</span>}
              {entry.sample.signalDbm !== null && <span className="tabular-nums">{entry.sample.signalDbm} dBm</span>}
              {entry.sample.rxMbps !== null && <span className="tabular-nums">RX {formatMbps(entry.sample.rxMbps)}</span>}
              {entry.sample.txMbps !== null && <span className="tabular-nums">TX {formatMbps(entry.sample.txMbps)}</span>}
              {entry.sample.provenance === "demo" && <span className="text-muted-foreground">Demo recording</span>}
            </>}
          </div>
        </> : <p role="status">{error?.message ?? (data ? <>
          No connection history in this range. Watch this device in <Link to={pathFor("internet", { section: "monitoring" })}
            className="font-medium underline underline-offset-2">local monitoring</Link> to collect samples.
        </> : "Loading connection history…")}</p>}
      </div>
      {topology && <NetworkMap snapshot={topology.snapshot} wiredLinks={wiredLinks} includedIds={null}
        selectedId={topology.path[0] ?? null} selection={topology.path.length ? { mode: "path", nodes: topology.path } : null}
        previousViewport={viewport} detailsOverlay={null} preview={null} historical />}
    </section>
  );
}

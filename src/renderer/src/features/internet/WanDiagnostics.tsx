import { Download } from "lucide-react";
import { useEffect, useState } from "react";

import { bridge, execute, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card, Empty, Section } from "~/components/ui/card";
import { SectionError } from "~/components/ui/page";
import { TextLink } from "~/components/ui/text-link";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { StatusDot } from "~/components/ui/status";
import { datedName, saveTextFile } from "~/lib/saveFile";
import { formatCount } from "../../../../core/format";
import type { WanHistoryResult } from "../../../../core/commands/wan";
import type { Network } from "../../../../core/model";
import type { RecoverySnapshot } from "../../../../core/recovery";
import type { WanQualityState } from "../../../../core/wan/quality";
import type { WanIncident, WanTimelineEvent } from "../../../../core/wan/timeline";
import { DesktopProbeControls } from "./DesktopProbeControls";

const RANGES = [
  { value: "hour", label: "Last hour" },
  { value: "day", label: "Last 24 hours" },
] as const;

const STATES: Record<WanQualityState, string> = {
  healthy: "Healthy",
  degraded: "Degraded",
  "wan-unreachable": "WAN unreachable",
  "gateway-only": "Gateway-only issue",
  "dns-only": "DNS-only issue",
  "cloud-only": "eero Cloud-only issue",
  "target-only": "Single external target issue",
  mixed: "Mixed reachability issues",
  "insufficient-data": "Insufficient data",
};

const TARGETS = {
  gateway: "Gateway",
  external: "External targets",
  dns: "DNS",
  "eero-cloud": "eero Cloud",
};

const GAP_LABELS = {
  "lifecycle-gap": "Monitoring lifecycle interruption",
  "missing-samples": "Missing scheduled samples",
  "insufficient-data": "Incomplete sample",
  "binding-unavailable": "Desktop LAN binding unavailable",
  "cloud-dns-unavailable": "Classification limited by the eero cloud DNS lookup",
};

const ENDINGS: Record<WanIncident["ending"], string> = {
  "observed-recovery": "Recovery observed",
  "state-change": "Changed to another issue",
  "sampling-gap": "Recovery unknown across sampling gap",
  "end-of-history": "Recovery unobserved by end of history",
};

const EVENT_KINDS: Record<WanTimelineEvent["kind"], string> = {
  node: "Node",
  "client-association": "Client association",
  firmware: "Firmware",
  configuration: "Configuration",
};

const EVENT_SOURCES: Record<WanTimelineEvent["source"], string> = {
  monitor: "Local monitor",
  configuration: "Configuration snapshot",
  synthetic: "Synthetic demo",
};

const VIEWPOINTS = {
  synthetic: "Synthetic desktop probe",
  "desktop-local": "This desktop",
};

const CONFIG_GROUPS: Readonly<Record<string, string>> = {
  reservation: "Address reservation",
  forward: "Port forwarding rule",
  profile: "Profile",
  schedule: "Profile schedule",
  domain_entry: "Domain list entry",
};

type Evidence = WanHistoryResult["evidence"];
type Timeline = WanHistoryResult["timeline"];
type Range = WanHistoryResult["range"];

const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function measure(value: number | null, unit: "ms" | "%" | "Mbps") {
  return value === null ? "Unavailable" : `${decimal.format(value)}${unit === "%" ? "" : " "}${unit}`;
}

function UtcTime({ at }: { at: string | number }) {
  const iso = typeof at === "number" ? new Date(at).toISOString() : at;
  return <time className="tabular-nums" dateTime={iso}>{iso.replace("T", " ").replace(/(?:\.\d+)?Z$/, " UTC")}</time>;
}

export function WanDiagnostics() {
  const [range, setRange] = useState<Range>("hour");
  const [selectedNetworkId, setSelectedNetworkId] = useState<string | null>(null);
  useEffect(() => bridge().on?.((event) => {
    if (event.type === "network.selected") setSelectedNetworkId(event.networkId);
  }), []);
  const network = useQuery<Network>("network.get", undefined, { poll: true });
  const networkId = selectedNetworkId ?? network.data?.id;
  const history = useQuery<WanHistoryResult>("wan.history", { range, networkId }, { enabled: networkId !== undefined, poll: true });
  const data = history.data?.networkId === networkId && history.data?.range === range ? history.data : undefined;
  const error = networkId ? history.error : network.error;
  const state = data?.latestSample?.state;
  const tone = state === "healthy" ? "success" : state === "wan-unreachable" ? "destructive"
    : state && state !== "insufficient-data" ? "warning" : "muted";
  const source = data && {
    synthetic: "Synthetic demo data",
    recorded: "Recorded monitoring data",
    unavailable: "Monitoring data unavailable",
  }[data.availability];
  const hasSpeed = data?.evidence.speed.download.measurements || data?.evidence.speed.upload.measurements;

  return (
    <Section
      id="internet-wan"
      title="WAN diagnostics"
      tools={
        <div className="flex flex-wrap items-center gap-3">
          <TextLink to="/internet" className="text-xs">Back to Internet</TextLink>
          <Select items={RANGES} value={range} onValueChange={(value) => value && setRange(value)}>
            <SelectTrigger size="tool" aria-label="WAN history range"><SelectValue /></SelectTrigger>
            <SelectPopup>
              {RANGES.map((item) => (
                <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {networkId ? <DesktopProbeControls key={networkId} networkId={networkId} onChange={() => void history.refetch()} /> : null}
      {data?.availability === "unavailable" ? (
        <div className="flex flex-col gap-4">
          <Card><Empty>No WAN measurements are available for this network.</Empty></Card>
          {hasSpeed ? <GatewaySpeed speed={data.evidence.speed} /> : null}
          {data.timeline.events.length > 0 || data.timeline.gaps.some((gap) => gap.reason === "binding-unavailable")
            ? <TimelineHistory timeline={data.timeline} /> : null}
          {hasSpeed ? <EvidenceExport key={`${data.networkId}:${data.range}`} range={data.range} networkId={data.networkId} /> : null}
        </div>
      ) : data ? (
        <div className="flex flex-col gap-4">
          <Card padded className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
            <div>
              <h3 className="flex items-center gap-2 font-medium">
                <StatusDot tone={tone} />
                {state ? STATES[state] : "No quality samples"}
              </h3>
              <p className="mt-1 text-xs text-muted-foreground">
                {data.latestSample ? <>Latest sample <UtcTime at={data.latestSample.observedAt} /></> : "Quality is unknown for this range."}
              </p>
            </div>
            <div className="text-xs text-muted-foreground">
              <p className="font-medium text-foreground">{source}</p>
              <p className="mt-1">Measurement viewpoint · {VIEWPOINTS[data.evidence.probeViewpoint]}</p>
            </div>
          </Card>
          <ProbeSummary evidence={data.evidence} />
          <GatewaySpeed speed={data.evidence.speed} />
          <TimelineHistory timeline={data.timeline} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">The JSON report omits site, target and device identifiers and free text.</p>
            <EvidenceExport key={`${data.networkId}:${data.range}`} range={data.range} networkId={data.networkId} />
          </div>
        </div>
      ) : error ? (
        <SectionError what="WAN history" error={error} onRetry={() => void (networkId ? history.refetch() : network.refetch())} />
      ) : (
        <Card aria-busy="true" className={history.fading ? "opacity-40" : undefined}>
          <Empty role="status">Loading WAN history…</Empty>
        </Card>
      )}
      {data ? (
        <ConfigurationHistory
          key={data.networkId}
          networkId={data.networkId}
          snapshots={data.configuration}
          showRecovery={network.data?.id === data.networkId && network.data.connectionMode === "nat"}
        />
      ) : null}
    </Section>
  );
}

function ConfigurationHistory({ networkId, snapshots, showRecovery }: {
  networkId: string;
  snapshots: WanHistoryResult["configuration"];
  showRecovery: boolean;
}) {
  const [saving, setSaving] = useState<number | null>(null);
  const [error, setError] = useState("");

  async function download(observedAt: number) {
    setSaving(observedAt);
    setError("");
    try {
      const result = await execute<RecoverySnapshot>("wan.config.snapshot", { networkId, observedAt });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      await saveTextFile(datedName("network-recovery", "json", new Date(observedAt)), JSON.stringify(result.result, null, 2));
    } finally {
      setSaving(null);
    }
  }

  return (
    <Card padded className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Configuration history</h3>
        {showRecovery ? <TextLink to="/settings/ports" className="text-xs">Settings recovery</TextLink> : null}
      </div>
      {snapshots.length ? (
        <ol aria-label="Configuration snapshots" className="divide-y divide-border/60">
          {snapshots.map((snapshot) => (
            <li key={snapshot.observedAt} className="py-2 first:pt-0 last:pb-0">
              <details className="text-xs">
                <summary className="cursor-pointer rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring">
                  <UtcTime at={snapshot.observedAt} />
                  {" · "}{snapshot.source === "synthetic" ? "Synthetic snapshot" : "Provider snapshot"}
                  {" · "}{snapshot.previousObservedAt === null ? "First retained snapshot"
                    : snapshot.changes.length === 1 ? "1 observed change" : `${formatCount(snapshot.changes.length)} observed changes`}
                </summary>
                <div className="mt-2 flex flex-col items-start gap-2 text-muted-foreground">
                  {snapshot.previousObservedAt === null ? null : <p>Compared with <UtcTime at={snapshot.previousObservedAt} /></p>}
                  {snapshot.changes.length ? <ul className="list-disc ps-4">
                    {snapshot.changes.map((change) => (
                      <li key={change.settingId}>
                        {CONFIG_GROUPS[change.settingId.split(":")[0] ?? ""] ?? "Setting"} {change.kind}{change.actor ? ` · ${change.actor}` : ""}
                      </li>
                    ))}
                  </ul> : null}
                  {snapshot.unavailableSettings ? <p>{formatCount(snapshot.unavailableSettings)} settings unavailable for comparison.</p> : null}
                  {snapshot.hasSnapshot ? (
                    <Button variant="outline" size="sm" disabled={saving !== null} onClick={() => void download(snapshot.observedAt)}>
                      Save private snapshot
                    </Button>
                  ) : null}
                </div>
              </details>
            </li>
          ))}
        </ol>
      ) : <p className="text-xs text-muted-foreground">No scheduled snapshots are available for this network.</p>}
      {error ? <span role="status" className="text-xs text-muted-foreground">{error}</span> : null}
    </Card>
  );
}

function ProbeSummary({ evidence }: { evidence: Evidence }) {
  const count = evidence.qualitySampleCount;
  return (
    <Card padded>
      <h3 className="font-medium">Reachability and probe quality</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        <UtcTime at={evidence.window.from} /> to <UtcTime at={evidence.window.to} />
        {" · "}{formatCount(count)} {count === 1 ? "sample" : "samples"}
      </p>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-start text-xs tabular-nums" aria-label="Probe quality by target">
          <thead className="text-muted-foreground">
            <tr className="[&>th]:pb-2 [&>th]:pe-3 [&>th]:text-start [&>th]:font-medium">
              <th scope="col">Target</th>
              <th scope="col">Replies</th>
              <th scope="col">Loss</th>
              <th scope="col">Mean latency</th>
              <th scope="col">Mean jitter</th>
            </tr>
          </thead>
          <tbody>
            {evidence.targetSummaries.map((summary) => (
              <tr key={summary.target} className="border-t border-border/60 [&>td]:py-2 [&>td]:pe-3">
                <th scope="row" className="py-2 pe-3 text-start font-medium">{TARGETS[summary.target]}</th>
                <td className="whitespace-nowrap">{summary.attempted === 0 ? "Unavailable" : `${formatCount(summary.received)} / ${formatCount(summary.attempted)}`}</td>
                <td className="whitespace-nowrap">{measure(summary.lossPercent, "%")}</td>
                <td className="whitespace-nowrap">{measure(summary.latency?.mean ?? null, "ms")}</td>
                <td className="whitespace-nowrap">{measure(summary.jitter?.mean ?? null, "ms")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function GatewaySpeed({ speed }: { speed: Evidence["speed"] }) {
  return (
    <Card padded>
      <h3 className="font-medium">eero gateway speed and ISP plan</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        {speed.measurementSource === "synthetic"
          ? "Synthetic gateway speed tests and plan"
          : "Gateway speed tests via eero Cloud · Subscriber-entered plan"}
      </p>
      <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        {(["download", "upload"] as const).map((direction) => {
          const { measurements, planComparison } = speed[direction];
          return (
            <div key={direction} className="text-xs">
              <dt className="font-medium capitalize">{direction}</dt>
              <dd className="mt-1 text-muted-foreground tabular-nums">
                Mean {measure(measurements?.mean ?? null, "Mbps")}
                {measurements ? ` · ${formatCount(measurements.count)} ${measurements.count === 1 ? "test" : "tests"}` : ""}
              </dd>
              <dd className="text-muted-foreground tabular-nums">
                Plan {measure(planComparison?.advertisedMbps ?? null, "Mbps")}
                {planComparison?.meanPercentOfPlan != null ? ` · ${measure(planComparison.meanPercentOfPlan, "%")} of plan` : ""}
              </dd>
            </div>
          );
        })}
      </dl>
    </Card>
  );
}

function TimelineHistory({ timeline }: { timeline: Timeline }) {
  return (
    <Card padded className="flex flex-col gap-3">
      <h3 className="font-medium">Incidents and sampling gaps</h3>
      {timeline.incidents.length ? (
        <ol className="divide-y divide-border/60">
          {timeline.incidents.map((incident) => (
            <li key={incident.firstObservedAt} className="py-3 first:pt-0 last:pb-0">
              <IncidentDetails incident={incident} />
            </li>
          ))}
        </ol>
      ) : <p className="text-xs text-muted-foreground">No incidents observed in this range.</p>}
      {timeline.gaps.length ? (
        <ul aria-label="Sampling gaps" className="divide-y divide-border/60 border-t border-border/60">
          {timeline.gaps.map((gap, index) => (
            <li key={`${gap.reason}-${gap.from}-${gap.to}-${index}`} className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-2 text-xs last:pb-0">
              <span className="font-medium">{GAP_LABELS[gap.reason]}</span>
              <span className="text-muted-foreground">
                <UtcTime at={gap.from} />{gap.to - gap.from <= 1 ? null : <> to <UtcTime at={gap.to} /></>}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {timeline.events.length ? (
        <details className="rounded-sm border-t border-border/60 pt-3 text-xs">
          <summary className="cursor-pointer rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring">
            Timeline events ({formatCount(timeline.events.length)})
          </summary>
          <TimelineEvents events={timeline.events} />
        </details>
      ) : null}
    </Card>
  );
}

function IncidentDetails({ incident }: { incident: WanIncident }) {
  return (
    <>
      <h4 className="text-[13px] font-medium">{STATES[incident.state]}</h4>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <p>First observed <UtcTime at={incident.firstObservedAt} /></p>
        <p>Last observed <UtcTime at={incident.lastObservedAt} /></p>
        <p>Observed span {incident.observedSpanMs === 0 ? "single observation" : `${decimal.format(incident.observedSpanMs / 1000)} s`}</p>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <p>Exact onset unknown</p>
        {incident.previousHealthyObservedAt === null ? null : <p>Previously healthy <UtcTime at={incident.previousHealthyObservedAt} /></p>}
        <p>
          {ENDINGS[incident.ending]}{incident.recoveryObservedAt === null ? null : <> <UtcTime at={incident.recoveryObservedAt} /></>}
        </p>
      </div>
      {incident.relatedEvents.length ? (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring">
            Nearby events ({formatCount(incident.relatedEvents.length)}) · Timing only
          </summary>
          <TimelineEvents events={incident.relatedEvents} />
        </details>
      ) : null}
    </>
  );
}

function TimelineEvents({ events }: { events: readonly WanTimelineEvent[] }) {
  return (
    <ul className="mt-2 divide-y divide-border/60">
      {events.map((event, index) => (
        <li key={`${event.source}-${event.kind}-${event.observedAt}-${index}`} className="py-2 first:pt-0 last:pb-0">
          <p>{EVENT_KINDS[event.kind]} · {EVENT_SOURCES[event.source]} · <UtcTime at={event.observedAt} /></p>
          {event.previousObservedAt === undefined ? null : (
            <p className="mt-1 text-muted-foreground">Prior observation <UtcTime at={event.previousObservedAt} /></p>
          )}
          {event.summary ? <p className="mt-1 break-words text-muted-foreground">{event.summary}</p> : null}
          {event.deviceIds.length ? (
            <p className="mt-1 break-all text-muted-foreground">Devices · {event.deviceIds.join(", ")}</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function EvidenceExport({ range, networkId }: { range: Range; networkId: string }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const run = async () => {
    setBusy(true);
    setMessage("");
    try {
      const result = await execute<Evidence>("wan.evidence.export", { range, networkId });
      if (!result.ok) {
        setMessage(result.error.message);
        return;
      }
      const saved = await saveTextFile(datedName("wan-evidence", "json"), JSON.stringify(result.result, null, 2));
      if (saved.status === "failed") setMessage(saved.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run()}>
        <Download />
        Export ISP evidence…
      </Button>
      <span className="text-xs text-muted-foreground" role="status">{message}</span>
    </div>
  );
}

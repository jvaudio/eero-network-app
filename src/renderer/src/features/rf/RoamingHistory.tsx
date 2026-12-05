import { Card, Empty, Section } from "~/components/ui/card";
import { formatMbps, networkClock } from "../../../../core/format";
import type { RoamingEndpoint, RoamingHistoryEvent, RoamingProvenance } from "../../../../core/rf/roaming";

const historyClock = networkClock("UTC");
const sources: Record<RoamingProvenance, string> = {
  synthetic: "Synthetic snapshots",
  demo: "Demo snapshots",
  fake: "Fake provider snapshots",
  "provider-snapshot": "Provider snapshots",
  collector: "Local collector",
};

const gapReasons = {
  cadence: "Too much time elapsed between snapshots.",
  "conflicting-snapshots": "Snapshots at the same time disagreed.",
  "missing-status": "A snapshot did not contain the device status.",
  "source-changed": "The snapshot source changed.",
};

function EventTime({ ms }: { ms: number }) {
  return <time dateTime={new Date(ms).toISOString()}>{historyClock.full(ms)}</time>;
}

function Association({
  label, endpoint, apNames,
}: {
  label: string;
  endpoint: RoamingEndpoint;
  apNames?: Readonly<Record<string, string>>;
}) {
  const { apId, band, signalDbm, rxMbps, txMbps } = endpoint;
  const name = apId && apNames && Object.hasOwn(apNames, apId) ? apNames[apId]?.trim() : "";
  const bandLabel = band === "wired" ? "Wired" : band === null ? "Band unknown" : `${band} GHz`;

  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="wrap-anywhere text-sm">{name || "Unknown access point"} · {bandLabel}</p>
      <p className="text-xs text-muted-foreground tabular-nums">
        Signal {signalDbm === null ? "-" : `${signalDbm} dBm`} · RX {formatMbps(rxMbps)} · TX {formatMbps(txMbps)}
      </p>
    </div>
  );
}

function eventTitle(event: RoamingHistoryEvent): string {
  switch (event.kind) {
    case "roam":
      if (event.apChanged && event.bandChanged) return "Inferred access point and band change";
      return event.apChanged ? "Inferred access point change" : "Inferred band change";
    case "offline":
      return "Offline observed";
    case "reconnect":
      return "Reconnect observed";
    case "gap":
      return "Sampling gap";
  }
}

export function RoamingHistory({
  events, apNames,
}: {
  events: readonly RoamingHistoryEvent[];
  apNames?: Readonly<Record<string, string>>;
}) {
  const ordered = [...events].sort((a, b) => b.endMs - a.endMs || (b.startMs ?? -Infinity) - (a.startMs ?? -Infinity));

  return (
    <Section title="Roaming history" aria-label="Roaming history">
      <Card>
        {ordered.length === 0 ? (
          <Empty>No roaming, offline, reconnect, or sampling gap events in the collected history.</Empty>
        ) : (
          <ol role="list" className="divide-y divide-border/50">
            {ordered.map((event, index) => (
              <li key={`${event.kind}-${event.endMs}-${index}`} className="space-y-2.5 px-5 py-3">
                <h3 className="text-sm font-medium">{eventTitle(event)}</h3>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {event.startMs === null ? (
                    <>Snapshot at <EventTime ms={event.endMs} /></>
                  ) : (
                    <><EventTime ms={event.startMs} /> to <EventTime ms={event.endMs} /></>
                  )}
                </p>
                {event.kind === "roam" && event.before && event.after && (
                  <div className="grid gap-x-4 gap-y-2 @sm:grid-cols-2">
                    <Association label="Before" endpoint={event.before} apNames={apNames} />
                    <Association label="After" endpoint={event.after} apNames={apNames} />
                  </div>
                )}
                {event.kind === "gap" && (
                  <p className="wrap-anywhere text-sm">
                    {event.reason === "collection-failed" ? <>Collection failed ({event.collectionReason}).</> : gapReasons[event.reason]}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">{event.provenance.map((source) => sources[source]).join(" · ")}</p>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </Section>
  );
}

import { useState } from "react";

import { useQuery } from "~/app/useCommand";
import { BarChart } from "~/components/charts/BarChart";
import { SectionError } from "~/components/ui/page";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { bandColor } from "~/lib/chartColors";
import type { CapabilityDecision } from "../../../../core/capabilities";
import { formatPercent, networkClock } from "../../../../core/format";
import type { RadioHistory, RadioHistoryHours } from "../../../../core/plus";
import { capabilityMessage } from "./capabilityMessage";

const RANGES = [{ value: "6", label: "Last 6 hours" }, { value: "24", label: "Last 24 hours" }];

export function RadioHistorySection({ networkId, eligibility }: { networkId: string; eligibility: CapabilityDecision }) {
  const [open, setOpen] = useState(false);
  if (eligibility.state !== "available") {
    return (
      <section className="space-y-1 px-5 py-4">
        <h3 className="text-sm font-medium">Historical Wi-Fi radio analytics</h3>
        <p className="text-xs text-muted-foreground">{capabilityMessage(eligibility, "Reading")}</p>
      </section>
    );
  }
  return (
    <details className="px-5 py-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium focus-visible:outline-ring">Historical Wi-Fi radio analytics</summary>
      {open && <RadioHistoryView networkId={networkId} />}
    </details>
  );
}

type HistoryRadio = RadioHistory["radios"][number];
const radioKey = ({ band, radio }: HistoryRadio) => [band, radio].filter(Boolean).join("-");
const radioLabel = ({ band, radio }: HistoryRadio) => `${band} GHz${radio ? ` (${radio})` : ""}`;

function RadioHistoryView({ networkId }: { networkId: string }) {
  const [hours, setHours] = useState<RadioHistoryHours>(6);
  const [eero, setEero] = useState("");
  const [band, setBand] = useState("");
  const query = useQuery<RadioHistory>("plus.radio.history", { networkId, hours });
  const history = query.data?.networkId === networkId && query.data.hours === hours ? query.data : undefined;
  const radios = history?.radios ?? [];
  const eeros = Array.from(new Map(radios.map(({ eeroId, location }) => [eeroId, location])), ([value, label], index) =>
    ({ value, label: label ?? `eero ${index + 1}` }));
  const chosen = eeros.find((item) => item.value === eero) ?? eeros[0];
  const bands = radios.filter((radio) => radio.eeroId === chosen?.value);
  const radio = bands.find((item) => radioKey(item) === band) ?? bands[0];

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select items={RANGES} value={String(hours)} onValueChange={(value) => setHours(value === "24" ? 24 : 6)}>
          <SelectTrigger size="tool" aria-label="Radio history range"><SelectValue /></SelectTrigger>
          <SelectPopup>{RANGES.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectPopup>
        </Select>
        {chosen && radio && (
          <>
            <Select items={eeros} value={chosen.value} onValueChange={(value) => setEero(value ?? "")}>
              <SelectTrigger size="tool" aria-label="History eero"><SelectValue /></SelectTrigger>
              <SelectPopup>{eeros.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectPopup>
            </Select>
            <Select items={bands.map((item) => ({ value: radioKey(item), label: radioLabel(item) }))}
              value={radioKey(radio)} onValueChange={(value) => setBand(value ?? "")}>
              <SelectTrigger size="tool" aria-label="History radio band"><SelectValue /></SelectTrigger>
              <SelectPopup>{bands.map((item) => <SelectItem key={radioKey(item)} value={radioKey(item)}>{radioLabel(item)}</SelectItem>)}</SelectPopup>
            </Select>
          </>
        )}
      </div>
      {query.error ? <SectionError what="radio history" error={query.error} onRetry={() => void query.refetch({ fresh: true })} />
        : history && radio ? <ChannelBusyness history={history} radio={radio} />
        : <p className="text-xs text-muted-foreground" role="status">
          {history ? "eero returned no radio readings for this range." : "Loading radio history…"}
        </p>}
    </div>
  );
}

function ChannelBusyness({ history, radio }: { history: RadioHistory; radio: HistoryRadio }) {
  const clock = networkClock(history.timezone);
  const from = Date.parse(history.from);
  const interval = history.intervalMinutes * 60_000;
  const coverage = radio.busy.filter((value) => value !== null).length;
  const facts = [
    { label: "Average busyness", value: formatPercent(radio.averageBusy) },
    { label: "Peak sample", value: formatPercent(radio.peakBusy) },
    { label: radio.channels.length === 1 ? "Channel" : "Channels in this range", value: radio.channels.join(", ") || "Unavailable" },
  ];
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {history.source === "demo" ? "Demo data" : "eero radio history"} · {history.timezone ?? "UTC"} · {history.intervalMinutes}-minute averages
      </p>
      <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        {facts.map(({ label, value }) => (
          <div key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">{coverage} of {radio.busy.length} intervals have readings.</p>
      <BarChart
        series={[{ id: "busyness", label: "Average busyness", color: bandColor(radio.band), values: radio.busy }]}
        labels={radio.busy.map((_, index) => clock.time(from + interval * index))}
        tooltipLabels={radio.busy.map((_, index) => {
          const at = from + interval * index;
          return `${clock.dateTime(at)} – ${clock.time(at + interval)}`;
        })}
        format={formatPercent}
        ariaLabel={`Historical channel busyness for ${radioLabel(radio)}`}
        max={100}
        missingLabel="Unavailable"
        emptyText="Reported busyness was 0% in this range."
      />
    </div>
  );
}

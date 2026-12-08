import { useState } from "react";

import { useQuery } from "~/app/useCommand";
import { BarChart } from "~/components/charts/BarChart";
import { SectionError } from "~/components/ui/page";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { seriesColors } from "~/lib/chartColors";
import type { CapabilityDecision } from "../../../../core/capabilities";
import { formatBytes } from "../../../../core/format";
import type { ExtendedUsage, ProfileList } from "../../../../core/model";
import { capabilityMessage } from "./capabilityMessage";

const RANGES = [
  { value: "30", label: "Last 30 days" },
  { value: "90", label: "Last 90 days" },
] as const;
const dates = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const fullDates = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

export function ExtendedUsageSection({ networkId, eligibility }: { networkId: string; eligibility: CapabilityDecision }) {
  const [open, setOpen] = useState(false);
  if (eligibility.state !== "available") {
    return (
      <section className="space-y-1 px-5 py-4">
        <h3 className="text-sm font-medium">Extended data usage</h3>
        <p className="text-xs text-muted-foreground">{capabilityMessage(eligibility, "Reading")}</p>
      </section>
    );
  }
  return (
    <details className="px-5 py-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium focus-visible:outline-ring">Extended data usage</summary>
      {open && <History networkId={networkId} />}
    </details>
  );
}

function History({ networkId }: { networkId: string }) {
  const [days, setDays] = useState<30 | 90>(30);
  const [profile, setProfile] = useState("");
  const profiles = useQuery<ProfileList>("profile.list", { networkId });
  const query = useQuery<ExtendedUsage>("usage.extended", { networkId, days, profile: profile || undefined });
  const history = query.data;
  const options = [
    { value: "", label: "Entire network" },
    ...(profiles.data?.profiles ?? []).map(({ id, name }) => ({ value: id, label: name })),
  ];
  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select items={RANGES} value={String(days)} onValueChange={(value) => setDays(value === "90" ? 90 : 30)}>
          <SelectTrigger size="tool" aria-label="History range"><SelectValue /></SelectTrigger>
          <SelectPopup>{RANGES.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectPopup>
        </Select>
        <Select items={options} value={profile} onValueChange={(value) => setProfile(value ?? "")}>
          <SelectTrigger size="tool" aria-label="Usage scope"><SelectValue /></SelectTrigger>
          <SelectPopup>{options.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectPopup>
        </Select>
      </div>
      {profiles.error && <p className="text-xs text-muted-foreground" role="status">Profiles could not be loaded. Network usage is still available.</p>}
      {query.error ? (
        <SectionError what="extended data usage" error={query.error} onRetry={() => void query.refetch({ fresh: true })} />
      ) : history?.networkId === networkId && history.profileId === (profile || null) && history.days.length === days ? (
        <DailyHistory history={history} />
      ) : <p className="text-xs text-muted-foreground" role="status">Loading daily usage…</p>}
    </div>
  );
}

function DailyHistory({ history }: { history: ExtendedUsage }) {
  const { days, failedWindows, source, timezone } = history;
  const down = days.map((day) => day.down);
  const up = days.map((day) => day.up);
  const complete = days.filter((day) => day.down !== null && day.up !== null).length;
  const asDate = (date: string) => new Date(date);
  const first = days[0];
  const last = days.at(-1);
  const totalLabel = (values: (number | null)[]) => values.some((value) => value !== null)
    ? formatBytes(values.reduce<number>((total, value) => total + (value ?? 0), 0)) : "Unavailable";
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        {first && last && <>{fullDates.format(asDate(first.date))} – {fullDates.format(asDate(last.date))} · </>}
        {source === "demo" ? "Demo data" : "eero WAN data"} · {timezone}
      </p>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:flex sm:gap-8">
        <div>
          <dt className="text-xs text-muted-foreground">Reported download</dt>
          <dd className="font-medium tabular-nums">{totalLabel(down)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Reported upload</dt>
          <dd className="font-medium tabular-nums">{totalLabel(up)}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted-foreground">
        <p>
          {complete} of {days.length} days have both readings.
          {failedWindows > 0 && " Some dates could not be loaded. Refresh to try again."}
        </p>
        <div className="flex gap-3">
          {[["Download", seriesColors.download], ["Upload", seriesColors.upload]].map(([label, color]) => (
            <span key={label} className="flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-sm" style={{ backgroundColor: color }} />
              {label}
            </span>
          ))}
        </div>
      </div>
      <BarChart
        series={[
          { id: "download", label: "Download", color: seriesColors.download, values: down },
          { id: "upload", label: "Upload", color: seriesColors.upload, values: up },
        ]}
        labels={days.map(({ date }) => dates.format(asDate(date)))}
        format={formatBytes}
        ariaLabel="Daily data usage. Exact values and missing readings are in the daily readings table."
        total={false}
        missingLabel="Unavailable"
        emptyText="No reported traffic in this range. See daily readings for coverage."
      />
      <details className="border-t border-border/50 pt-3">
        <summary className="cursor-pointer text-xs font-medium focus-visible:outline-ring">Daily readings</summary>
        <div className="mt-2 max-h-72 overflow-auto" tabIndex={0} role="region" aria-label="Daily usage readings">
          <table className="w-full text-start text-xs">
            <thead className="sticky top-0 bg-card text-muted-foreground">
              <tr>
                <th scope="col" className="py-2 text-start font-medium">Date</th>
                <th scope="col" className="py-2 text-end font-medium">Download</th>
                <th scope="col" className="py-2 pr-2 text-end font-medium">Upload</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {[...days].reverse().map((day) => (
                <tr key={day.date}>
                  <th scope="row" className="py-2 text-start font-medium"><time dateTime={day.date}>{fullDates.format(asDate(day.date))}</time></th>
                  <td className="py-2 text-end">{day.down === null ? "Unavailable" : formatBytes(day.down)}</td>
                  <td className="py-2 pr-2 text-end">{day.up === null ? "Unavailable" : formatBytes(day.up)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

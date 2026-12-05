import { Activity, Download } from "lucide-react";
import { type ReactNode, useDeferredValue, useEffect, useId, useState } from "react";

import { bridge, useCommand, useQuery } from "~/app/useCommand";
import { useWrite } from "~/app/useWrite";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { PageHeader, Metric } from "~/components/ui/hero";
import { Input } from "~/components/ui/input";
import { SectionError } from "~/components/ui/page";
import { TextLink } from "~/components/ui/text-link";
import { useTopBarUpdated } from "~/features/shell/TopBar";
import { datedName, saveTextFile } from "~/lib/saveFile";
import { formatBytes, formatDuration, formatMbps, networkClock } from "../../../../core/format";
import type { DeviceList, Eero, Network } from "../../../../core/model";
import { desktopProbeLabels } from "../../../../core/monitoring/events";

type MonitoringSettings = {
  enabled: boolean;
  retentionDays: number;
  speedIntervalHours: number | null;
  billingDay: number;
  allowanceBytes: number | null;
  dailyThresholdBytes: number | null;
  thresholdPercent: number;
  quietStart: number | null;
  quietEnd: number | null;
};

type Source = { kind: string; viewpoint?: string | null };
type DailyUsage = {
  state: "complete" | "partial" | "unavailable";
  from: number;
  to: number;
  timezone: string | null;
  usedBytes: number | null;
  thresholdBytes: number | null;
  thresholdReached: boolean | null;
  asOf: number | null;
  source: Source | null;
  reason: string | null;
};
type Interval = { from: number; to: number; state: string; source: Source | null };
type Outage = Interval & { durationMs: number; attribution: string; reason: string | null };
type DeviceRecord = { id: string; note: string | null; watched: boolean };
type DeviceHistory = DeviceRecord & {
  networkId: string;
  spans: Array<Interval & { eeroId: string | null }>;
  alerts: Array<{ id: string; at: number; state: string; deviceId: string }>;
};

type MonitoringData = {
  networkId: string;
  settings: MonitoringSettings;
  devices: DeviceRecord[];
  outages: Outage[];
  current: Outage[];
  speeds: Array<{ at: number; downMbps: number | null; upMbps: number | null; rating: string | null; origin: string; source: string }>;
  weekly: { from: number; to: number; outageCount: number; presenceAlertCount: number; speedTestCount: number; unobservedMs: number };
  allowance: {
    state: string;
    reason: string | null;
    timezone: string | null;
    from: number;
    to: number;
    usedBytes: number | null;
    projectedBytes: number | null;
    allowanceBytes: number | null;
    thresholdReached: boolean;
    observedDays: number;
  };
  dailyUsage: DailyUsage;
  schedule: { nextAt: number | null; status: string | null };
};

const GB = 1_000_000_000;
const PAGE_SIZE = 50;
const ROWS = "max-h-64 divide-y divide-border/50 overflow-y-auto";
const META = "text-xs text-muted-foreground";
const STATES: Record<string, string> = {
  gateway: "Local gateway unreachable",
  wan: "WAN unreachable",
  cloud: "eero cloud unreachable",
  healthy: "Reachable",
  unobserved: "Unobserved",
  "provider-outage": "Provider-reported outage",
};
const SOURCES: Record<string, string> = { "eero-cloud": "eero cloud", host: "This computer", demo: "Demo", fake: "Fake provider", local: "Local collector" };
const TITLES: Record<string, string> = { isp: "Internet provider", eero: "eero", scheduled: "Scheduled" };
const USAGE_REASONS: Record<string, string> = {
  access_denied: "Your network permissions do not include usage.",
  bridge_mode: "Usage reporting requires eero to manage this network.",
  cloud_unavailable: "Usage cannot be verified while the eero service is unreachable.",
  evidence_stale: "The last usage capability check is out of date.",
  entitlement_denied: "Your current subscription does not include this usage data.",
  plus_required: "This usage data requires eero Plus.",
  rate_limited: "eero limited requests. Usage will be checked again later.",
};

function usageReason(reason: string): string {
  return USAGE_REASONS[reason] ?? (/^[a-z_]+$/.test(reason) ? "Available usage data could not be verified." : reason);
}

function label(value: string): string {
  return TITLES[value] ?? value.charAt(0).toUpperCase() + value.slice(1).replaceAll(/[-_]/g, " ");
}

function sourceLabel(source: Source | null, probes?: ReadonlyMap<string, string>): string {
  if (!source) return "No source";
  const viewpoint = source.viewpoint && (source.kind === "host" ? probes?.get(source.viewpoint) : label(source.viewpoint));
  return [SOURCES[source.kind] ?? label(source.kind), viewpoint].filter(Boolean).join(" · ");
}

function MonitoringPanel({ title, children, tools }: { title: string; children: ReactNode; tools?: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid min-w-0 content-start gap-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="text-base font-semibold">{title}</h2>
        {tools}
      </header>
      {children}
    </section>
  );
}

export function MonitoringSection() {
  const [selectedNetwork, setSelectedNetwork] = useState<string | null>(null);
  useEffect(() => bridge().on?.((event) => {
    if (event.type === "network.selected") setSelectedNetwork(event.networkId);
  }), []);
  const network = useQuery<Network>("network.get");
  const currentNetwork = selectedNetwork ?? network.data?.id;
  const query = useQuery<MonitoringData>("monitoring.get", { networkId: currentNetwork }, { enabled: !!currentNetwork, poll: 30 });
  useTopBarUpdated(query.fetchedAt);

  const data = query.data;
  const scoped = data && currentNetwork === data.networkId;
  const exportCsv = useCommand<{ networkId: string }, string>("monitoring.export");
  const clear = useWrite<{ networkId: string }>("monitoring.history.clear", { failure: "Couldn't clear history" });
  const [savingCsv, setSavingCsv] = useState(false);

  async function saveCsv() {
    if (!scoped) return;
    setSavingCsv(true);
    try {
      const result = await exportCsv.run({ networkId: data.networkId });
      if (result.ok) await saveTextFile(datedName("monitoring-history", "csv"), result.result);
    } finally {
      setSavingCsv(false);
    }
  }

  return (
    <>
      <PageHeader
        flat
        title="Monitoring"
        icon={Activity}
        status={scoped ? (
          <span>{data.settings.enabled ? "Collection enabled" : "Collection off"} · {data.settings.retentionDays} days of local retention</span>
        ) : "History collected by this app for the selected network."}
        actions={
          <>
            <TextLink to="/internet" className="me-2">Back to Internet</TextLink>
            <Button variant="outline" disabled={!scoped || savingCsv} onClick={() => void saveCsv()}>
              <Download aria-hidden="true" /> {savingCsv ? "Exporting…" : "Export CSV…"}
            </Button>
          </>
        }
      />
      {network.error && !currentNetwork ? (
        <SectionError what="the selected network" error={network.error} onRetry={() => void network.refetch()} />
      ) : query.error && !scoped ? (
        <SectionError what="monitoring history" error={query.error} onRetry={() => void query.refetch()} />
      ) : !scoped ? (
        <p role="status" className={META}>Loading monitoring history…</p>
      ) : (
        <>
          {query.error && (
            <div className="mb-4">
              <SectionError what="updated monitoring history" error={query.error} onRetry={() => void query.refetch()} />
            </div>
          )}
          <MonitoringBody key={data.networkId} data={data} refresh={() => query.refetch().then((snapshot) => !snapshot.error)} />
        </>
      )}
      {exportCsv.error && <p role="alert" className="mt-3 text-destructive">{exportCsv.error.message}</p>}
      {scoped && (
        <div className="mt-8 flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            tone="danger"
            disabled={clear.running || !!clear.asking}
            onClick={() => void clear.run({ networkId: data.networkId }, { success: "Local monitoring history cleared" })}
          >
            Clear history…
          </Button>
          <p className={META}>Clears records for the selected network. History stays on this computer. CSV includes outage and speed evidence in UTC and omits device identifiers and notes.</p>
        </div>
      )}
    </>
  );
}

function MonitoringBody({ data, refresh }: { data: MonitoringData; refresh: () => Promise<boolean> }) {
  const clock = networkClock(data.allowance.timezone);
  const probes = desktopProbeLabels([...data.outages, ...data.current]);
  const scheduleEnabled = data.settings.enabled && data.settings.speedIntervalHours !== null;
  return (
    <div className="grid gap-8">
      <div className="grid gap-8 lg:grid-cols-2">
        <MonitoringPanel title="Weekly health">
          <Card padded className="grid gap-4">
            <p className={META}>{clock.dateTime(data.weekly.from)} to {clock.full(data.weekly.to)}</p>
            <div className="grid grid-cols-2 gap-4">
              <Metric label="Outage records" value={data.weekly.outageCount} />
              <Metric label="Presence alerts" value={data.weekly.presenceAlertCount} />
              <Metric label="Local speed tests" value={data.weekly.speedTestCount} />
              <Metric label="Unobserved reachability" value={formatDuration(data.weekly.unobservedMs / 1000)} />
            </div>
          </Card>
        </MonitoringPanel>
        <MonitoringPanel title="Billing allowance">
          <Card padded className="grid gap-4">
            <p className={META}>{clock.day(data.allowance.from)} to {clock.day(data.allowance.to)} · {data.allowance.timezone ?? "UTC"}</p>
            <div className="grid grid-cols-2 gap-4">
              <Metric label="Used" value={formatBytes(data.allowance.usedBytes)} />
              <Metric label="Projected" value={formatBytes(data.allowance.projectedBytes)} />
              <Metric label="Allowance" value={formatBytes(data.allowance.allowanceBytes)} />
              <Metric label="Usage status" value={data.allowance.thresholdReached ? "Threshold reached" : label(data.allowance.state)} />
            </div>
            {data.allowance.observedDays > 0 && (
              <p className={META}>
                Usage recorded on {data.allowance.observedDays} {data.allowance.observedDays === 1 ? "day" : "days"} in this billing period.
              </p>
            )}
            {data.allowance.reason && <p className={META}>{usageReason(data.allowance.reason)}</p>}
          </Card>
          <DailyUsageCard usage={data.dailyUsage} enabled={data.settings.enabled} />
        </MonitoringPanel>
      </div>
      <MonitoringPanel title="Outage evidence">
        <Card padded className="grid gap-2">
          <p className="font-medium">Current observations</p>
          <p className={META}>Local reachability depends on this computer’s network. Provider reports and inferred outages are labeled separately.</p>
          <OutageRows rows={data.current} clock={clock} probes={probes} empty="No current observations." />
        </Card>
        <Card padded className="grid gap-2">
          <p className="font-medium">Outages and gaps</p>
          <OutageRows rows={data.outages} clock={clock} probes={probes} empty="No outages or gaps recorded." />
        </Card>
      </MonitoringPanel>
      <MonitoringPanel title="Local speed tests" tools={<TextLink to="/internet/history" className="text-xs">Internet speed test history</TextLink>}>
        <Card padded className="grid gap-2">
          <p className={META}>Manual tests are available on the Internet page.</p>
          <p className="font-medium">
            {scheduleEnabled
              ? data.schedule.status ? label(data.schedule.status) : "Schedule enabled"
              : "Scheduling off"}
            {scheduleEnabled && data.schedule.nextAt !== null ? ` · Next due ${clock.full(data.schedule.nextAt)}` : ""}
          </p>
          {data.speeds.length ? (
            <HistoryList items={data.speeds} name="Local speed test results">
              {(speed) => (
                <li className="flex flex-wrap justify-between gap-x-5 gap-y-1 py-2" key={speed.at}>
                  <div>
                    <div>{clock.full(speed.at)}</div>
                    <div className={META}>{label(speed.origin)} · {sourceLabel({ kind: speed.source })}{speed.rating ? ` · ${label(speed.rating)}` : ""}</div>
                  </div>
                  <div className="tabular-nums">{formatMbps(speed.downMbps)} down · {formatMbps(speed.upMbps)} up</div>
                </li>
              )}
            </HistoryList>
          ) : <p className={META}>No local speed tests recorded.</p>}
        </Card>
      </MonitoringPanel>
      <MonitoringPanel title="Device presence">
        <DevicePresence networkId={data.networkId} records={data.devices} clock={clock} />
      </MonitoringPanel>
      <MonitoringPanel title="Monitoring settings">
        <MonitoringForm networkId={data.networkId} settings={data.settings} refresh={refresh} />
      </MonitoringPanel>
    </div>
  );
}

function DailyUsageCard({ usage, enabled }: { usage: DailyUsage; enabled: boolean }) {
  const clock = networkClock(usage.timezone);
  return (
    <Card padded className="grid gap-3">
      <div className="grid gap-1">
        <h3 className="font-medium">Daily usage</h3>
        <p className={META}>{usage.timezone ? "Last finished local day" : "Last finished UTC day"} · {clock.day(usage.from)}{usage.timezone && ` · ${usage.timezone}`}</p>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Metric label="Observed usage" value={formatBytes(usage.usedBytes)} />
        <Metric label="Daily threshold" value={usage.thresholdBytes === null ? "Unset" : formatBytes(usage.thresholdBytes)} />
      </div>
      <div className="grid gap-1">
        <p className="text-xs font-medium">{label(usage.state)} evidence</p>
        <p className={META}>
          {sourceLabel(usage.source && { kind: usage.source.kind })}{usage.asOf !== null && ` · Recorded ${clock.full(usage.asOf)}`}
        </p>
        {!enabled ? <p className={META}>Local monitoring is off.</p> : usage.thresholdBytes === null ? (
          <p className={META}>Set a daily usage threshold in Monitoring settings.</p>
        ) : usage.state === "complete" && usage.thresholdReached !== null ? (
          <p className={META}>{usage.thresholdReached ? "Daily threshold reached" : "Below daily threshold"}</p>
        ) : (
          <p className={META}>A complete day of usage evidence is required to evaluate the threshold.</p>
        )}
        {usage.reason && <p className={META}>{usageReason(usage.reason)}</p>}
      </div>
    </Card>
  );
}

type Clock = ReturnType<typeof networkClock>;

function HistoryList<T>({ items, name, children }: { items: T[]; name: string; children: (item: T) => ReactNode }) {
  const [count, setCount] = useState(PAGE_SIZE);
  return (
    <>
      <ul aria-label={name} className={ROWS}>{items.slice(0, count).map(children)}</ul>
      {items.length > count && (
        <div>
          <Button size="sm" variant="ghost" onClick={() => setCount((previous) => previous + PAGE_SIZE)}>Show more</Button>
        </div>
      )}
    </>
  );
}

function OutageRows({ rows, clock, probes, empty }: { rows: Outage[]; clock: Clock; probes: ReadonlyMap<string, string>; empty: string }) {
  if (!rows.length) return <p className={META}>{empty}</p>;
  return (
    <HistoryList items={rows} name="Observation intervals">
      {(item) => (
        <li className="grid gap-1 py-2" key={`${item.from}:${item.to}:${item.state}:${sourceLabel(item.source, probes)}`}>
          <div>{STATES[item.state] ?? label(item.state)} <span className={META}>· {label(item.attribution)} · {formatDuration(item.durationMs / 1000)}</span></div>
          <div className={META}>{clock.full(item.from)} to {clock.full(item.to)} · {sourceLabel(item.source, probes)}</div>
          {item.reason && <p className={META}>{item.reason}</p>}
        </li>
      )}
    </HistoryList>
  );
}

function DevicePresence({ networkId, records, clock }: { networkId: string; records: DeviceRecord[]; clock: Clock }) {
  const devices = useQuery<DeviceList>("device.list", { networkId });
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<{ id: string; name: string } | null>(null);
  const term = useDeferredValue(search).trim().toLowerCase();
  const list = new Map(records.map((record) => [record.id, { ...record, name: "Previously observed device" }]));
  for (const device of devices.data?.devices ?? []) {
    const saved = list.get(device.id);
    list.set(device.id, { id: device.id, name: device.name, watched: saved?.watched ?? false, note: saved?.note ?? null });
  }
  const results = Array.from(list.values())
    .filter((device) => device.name.toLowerCase().includes(term) || device.note?.toLowerCase().includes(term))
    .sort((a, b) => Number(b.watched) - Number(a.watched) || a.name.localeCompare(b.name));

  return (
    <Card padded className="grid gap-3">
      <Input type="search" aria-label="Search device names and notes" placeholder="Search device names and notes" value={search} onChange={(event) => setSearch(event.target.value)} />
      {devices.error && <SectionError what="device names" error={devices.error} onRetry={() => void devices.refetch()} />}
      {results.length ? (
        <ul className={ROWS}>
          {results.map((device) => (
            <li key={device.id}>
              <Button
                className="h-auto w-full justify-between gap-3 px-2 py-2 text-start"
                variant="ghost"
                aria-pressed={selected?.id === device.id}
                onClick={() => setSelected(device)}
              >
                <span className="min-w-0">
                  <span className="block truncate">{device.name}</span>
                  {device.note && <span className={`block truncate ${META}`}>{device.note}</span>}
                </span>
                {device.watched && <span className={META}>Watched</span>}
              </Button>
            </li>
          ))}
        </ul>
      ) : <p className={META}>{devices.loading ? "Loading devices…" : "No matching devices."}</p>}
      {selected && <SelectedDevice key={selected.id} networkId={networkId} device={selected} clock={clock} />}
    </Card>
  );
}

function SelectedDevice({ device, clock, networkId }: { device: { id: string; name: string }; clock: Clock; networkId: string }) {
  const query = useQuery<DeviceHistory>("monitoring.device.get", { networkId, device: device.id }, { poll: 30 });
  const eeros = useQuery<Eero[]>("eero.list", { networkId }, { enabled: !!query.data?.spans.some((span) => span.eeroId) });
  if (query.error) return <SectionError what="device history" error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data || query.data.networkId !== networkId) return <p role="status" className={META}>Loading device history…</p>;
  const { spans, alerts } = query.data;
  const names = new Map(eeros.data?.map((eero) => [eero.id, eero.location]));
  return (
    <div className="grid gap-4 border-t pt-4">
      <h3 className="font-medium">{device.name}</h3>
      <DevicePreferences device={query.data} refresh={() => query.refetch().then((snapshot) => !snapshot.error)} />
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <h4 className="font-medium">Connection spans</h4>
          {spans.length ? (
            <HistoryList items={spans.toReversed()} name="Device connection spans">
              {(span) => (
                <li className="grid gap-1 py-2" key={`${span.from}:${span.to}:${span.state}`}>
                  <span>{label(span.state)}{span.eeroId ? ` · ${names.get(span.eeroId) ?? "Associated eero"}` : ""}</span>
                  <span className={META}>{clock.full(span.from)} to {clock.full(span.to)} · {sourceLabel(span.source)}</span>
                </li>
              )}
            </HistoryList>
          ) : <p className={META}>No connection spans recorded.</p>}
        </div>
        <div>
          <h4 className="font-medium">Presence alerts</h4>
          {alerts.length ? (
            <HistoryList items={alerts.toReversed()} name="Device presence alerts">
              {(alert) => (
                <li className="grid gap-1 py-2" key={alert.id}>
                  <span>{label(alert.state)}</span>
                  <span className={META}>{clock.full(alert.at)}</span>
                </li>
              )}
            </HistoryList>
          ) : <p className={META}>No presence alerts recorded.</p>}
        </div>
      </div>
    </div>
  );
}

function DevicePreferences({ device, refresh }: { device: DeviceHistory; refresh: () => Promise<boolean> }) {
  const noteId = useId();
  const watchedId = useId();
  const [draft, setDraft] = useState<{ note?: string; watched?: boolean }>({});
  const write = useWrite<{ networkId: string; device: string; note?: string; watched?: boolean }>("monitoring.device.set");
  return (
    <form className="grid gap-3" onSubmit={async (event) => {
      event.preventDefault();
      const result = await write.run({ networkId: device.networkId, device: device.id, ...draft }, { success: "Device preferences saved" });
      if (result?.ok && await refresh()) setDraft((current) => current === draft ? {} : current);
    }}>
      <div className="flex items-center gap-2">
        <Checkbox id={watchedId} checked={draft.watched ?? device.watched} onCheckedChange={(watched) => setDraft((prev) => ({ ...prev, watched }))} />
        <label htmlFor={watchedId}>Watch for presence changes</label>
      </div>
      <div className="grid gap-1">
        <label htmlFor={noteId}>Device note</label>
        <Input id={noteId} maxLength={500} value={draft.note ?? device.note ?? ""} onChange={(event) => setDraft((prev) => ({ ...prev, note: event.target.value }))} />
      </div>
      <div><Button type="submit" size="sm" variant="outline" disabled={write.running || Object.keys(draft).length === 0}>Save device preferences</Button></div>
    </form>
  );
}

const NUMBER_FIELDS = [
  { key: "retentionDays", label: "Retention (days)", min: 1, max: 365 },
  { key: "speedIntervalHours", label: "Run a speed test every (hours)", min: 1, max: 168, placeholder: "Off" },
  { key: "billingDay", label: "Billing cycle start day", min: 1, max: 31 },
  { key: "allowanceBytes", label: "Data allowance (GB)", min: 0.000000001, max: Number.MAX_SAFE_INTEGER / GB, placeholder: "Unset", step: 0.000000001, gigabytes: true },
  { key: "thresholdPercent", label: "Allowance alert (%)", min: 1, max: 100 },
  { key: "dailyThresholdBytes", label: "Daily usage threshold (GB)", min: 0.000000001, max: Number.MAX_SAFE_INTEGER / GB, placeholder: "Unset", step: 0.000000001, gigabytes: true },
  { key: "quietStart", label: "Quiet hours start (0–23)", min: 0, max: 23, placeholder: "Off" },
  { key: "quietEnd", label: "Quiet hours end (0–23)", min: 0, max: 23, placeholder: "Off" },
] as const;

function MonitoringForm({ networkId, settings, refresh }: { networkId: string; settings: MonitoringSettings; refresh: () => Promise<boolean> }) {
  const id = useId();
  const [enabled, setEnabled] = useState<boolean | undefined>();
  const [draft, setDraft] = useState<Partial<Record<(typeof NUMBER_FIELDS)[number]["key"], string>>>({});
  const write = useWrite<Partial<MonitoringSettings> & { networkId: string }>("monitoring.settings.set");
  const [error, setError] = useState("");

  return (
    <Card padded>
      <form className="grid gap-4" onSubmit={async (event) => {
        event.preventDefault();
        setError("");
        const changes: Partial<MonitoringSettings> = enabled === undefined ? {} : { enabled };
        for (const field of NUMBER_FIELDS) {
          const value = draft[field.key];
          if (value === undefined) continue;
          const amount = value === "" ? null : Number(value);
          Object.assign(changes, { [field.key]: "gigabytes" in field && amount !== null ? Math.round(amount * GB) : amount });
        }
        const next = { ...settings, ...changes };
        if ((next.quietStart === null) !== (next.quietEnd === null)) {
          setError("Enter both quiet hours or leave both blank.");
          return;
        }
        const result = await write.run({ networkId, ...changes }, { success: "Monitoring settings saved" });
        if (result?.ok && await refresh()) {
          setEnabled((current) => current === enabled ? undefined : current);
          setDraft((current) => current === draft ? {} : current);
        }
      }}>
        <div className="grid gap-2">
          <div className="flex items-center gap-2">
            <Checkbox id={`${id}-enabled`} checked={enabled ?? settings.enabled} onCheckedChange={setEnabled} />
            <label htmlFor={`${id}-enabled`} className="font-medium">Collect local monitoring history</label>
          </div>
          <p className={META}>Observation gaps can occur when the app quits, this computer sleeps, or evidence is unavailable.</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {NUMBER_FIELDS.map((field) => {
            const inputId = `${id}-${field.key}`;
            const saved = settings[field.key];
            const optional = "placeholder" in field;
            return (
              <div key={field.key} className="grid gap-1">
                <label htmlFor={inputId} className="text-xs font-medium">{field.label}</label>
                <Input
                  id={inputId}
                  type="number"
                  value={draft[field.key] ?? ("gigabytes" in field && saved !== null ? saved / GB : saved ?? "")}
                  min={field.min}
                  max={field.max}
                  step={"step" in field ? field.step : 1}
                  placeholder={optional ? field.placeholder : undefined}
                  required={!optional}
                  onChange={(event) => setDraft((prev) => ({ ...prev, [field.key]: event.target.value }))}
                />
              </div>
            );
          })}
        </div>
        <div className="grid gap-1">
          <p className={META}>Leave the daily usage threshold blank to turn it off.</p>
          <p className={META}>Quiet hours use the reported network time zone or UTC when it is unavailable. Leave both quiet-hour fields blank to disable them.</p>
        </div>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div><Button size="sm" type="submit" disabled={write.running || (enabled === undefined && Object.keys(draft).length === 0)}>Save settings</Button></div>
      </form>
    </Card>
  );
}

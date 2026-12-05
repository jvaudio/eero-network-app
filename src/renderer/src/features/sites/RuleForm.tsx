import { useId, useState, type FormEvent } from "react";

import { Checkbox } from "~/components/ui/checkbox";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { alertMetrics, type AlertMetric, type AlertRule } from "../../../../core/ops/alerts";

export const metricLabel: Record<AlertMetric, string> = {
  latencyMs: "Latency (ms)",
  lossPercent: "Packet loss (%)",
  jitterMs: "Jitter (ms)",
  dnsFailure: "DNS failure",
  eeroUnreachable: "eero unreachable",
  gatewayUnreachable: "Gateway unreachable",
};

const emptyRule = {
  metric: "latencyMs",
  threshold: 100,
  recoveryThreshold: 80,
  durationMs: 60_000,
  recoveryDurationMs: 30_000,
  maxSampleAgeMs: 120_000,
  notifyRecovery: true,
} as const;

type Window = { id: string; start: string; end: string };
const timeOfDay = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const utcDateTime = (epoch: number) => new Date(epoch).toISOString().slice(0, -1);
const utcMinute = (value: string) => {
  const [hours = NaN, minutes = NaN] = value.split(":").map(Number);
  return hours * 60 + minutes;
};

function useWindows(initial: { start: string; end: string }[]) {
  const [windows, setWindows] = useState<Window[]>(() =>
    initial.map((range, index) => ({ ...range, id: String(index) })),
  );
  return {
    windows,
    add: () => setWindows((previous) => [...previous, { start: "", end: "", id: crypto.randomUUID() }]),
    remove: (id: string) => setWindows((previous) => previous.filter((range) => range.id !== id)),
    update: (id: string, field: "start" | "end", value: string) =>
      setWindows((previous) => previous.map((range) => range.id === id ? { ...range, [field]: value } : range)),
  };
}

function Windows({
  title, type, fields,
}: {
  title: string;
  type: "time" | "datetime-local";
  fields: ReturnType<typeof useWindows>;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-2 text-xs font-medium">{title}</legend>
      {fields.windows.map((range, index) => (
        <div key={range.id} className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-0 flex-col gap-1 text-xs">
            Start <span className="sr-only">for window {index + 1}</span>
            <Input type={type} step={type === "datetime-local" ? "0.001" : undefined} required value={range.start}
              onChange={(event) => fields.update(range.id, "start", event.target.value)} />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs">
            End <span className="sr-only">for window {index + 1}</span>
            <Input type={type} step={type === "datetime-local" ? "0.001" : undefined} required value={range.end}
              onChange={(event) => fields.update(range.id, "end", event.target.value)} />
          </label>
          <Button type="button" variant="ghost" size="sm" onClick={() => fields.remove(range.id)}
            aria-label={`Remove ${title.toLowerCase()} window ${index + 1}`}>Remove</Button>
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" className="self-start" onClick={fields.add}>
        Add {type === "time" ? "quiet hours" : "maintenance window"}
      </Button>
    </fieldset>
  );
}

export function RuleForm({
  siteId, rule, busy, onSave, onCancel,
}: {
  siteId: string;
  rule: AlertRule | null;
  busy: boolean;
  onSave: (rule: AlertRule) => void;
  onCancel: () => void;
}) {
  const initial = rule ?? emptyRule;
  const recoveryId = useId();
  const [notifyRecovery, setNotifyRecovery] = useState(initial.notifyRecovery !== false);
  const [metric, setMetric] = useState<AlertMetric>(initial.metric);
  const binary = metric === "dnsFailure" || metric === "eeroUnreachable" || metric === "gatewayUnreachable";
  const quiet = useWindows(rule?.quietHours?.map(({ startMinuteUtc, endMinuteUtc }) => ({
    start: timeOfDay(startMinuteUtc), end: timeOfDay(endMinuteUtc),
  })) ?? []);
  const maintenance = useWindows(rule?.maintenance?.map(({ startAt, endAt }) => ({
    start: utcDateTime(startAt), end: utcDateTime(endAt),
  })) ?? []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const number = (name: string) => Number(form.get(name));
    const milliseconds = (name: string) => Math.round(number(name) * 1000);
    onSave({
      id: rule?.id ?? crypto.randomUUID(), siteId, metric,
      threshold: binary ? 1 : number("threshold"),
      recoveryThreshold: binary ? 0 : number("recoveryThreshold"),
      durationMs: milliseconds("duration"),
      recoveryDurationMs: milliseconds("recoveryDuration"),
      maxSampleAgeMs: milliseconds("sampleAge"),
      notifyRecovery,
      maintenance: maintenance.windows.map(({ start, end }) => ({
        startAt: Date.parse(`${start}Z`), endAt: Date.parse(`${end}Z`),
      })),
      quietHours: quiet.windows.map(({ start, end }) => ({
        startMinuteUtc: utcMinute(start), endMinuteUtc: utcMinute(end),
      })),
    });
  }

  return (
    <form aria-label={rule ? "Edit alert rule" : "Add alert rule"} onSubmit={submit}>
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            Condition
            <select value={metric} onChange={(event) => setMetric(event.target.value as AlertMetric)}
              className="h-8 rounded-lg border border-input bg-background px-2.5 text-sm focus-visible:ring-2 focus-visible:ring-ring">
              {alertMetrics.map((item) => <option key={item} value={item}>{metricLabel[item]}</option>)}
            </select>
          </label>
          {binary ? (
            <p className="self-end text-xs text-muted-foreground">Triggers on failure and recovers on success.</p>
          ) : (
            <>
              <NumberField name="threshold" label="Breach threshold" initial={initial.threshold}
                max={metric === "lossPercent" ? 100 : undefined} />
              <NumberField name="recoveryThreshold" label="Recovery threshold" initial={initial.recoveryThreshold}
                max={metric === "lossPercent" ? 100 : undefined} />
            </>
          )}
          <NumberField name="duration" label="Minimum breach duration (seconds)" initial={initial.durationMs / 1000} />
          <NumberField name="recoveryDuration" label="Minimum recovery duration (seconds)"
            initial={(initial.recoveryDurationMs ?? 0) / 1000} />
          <NumberField name="sampleAge" label="Maximum sample age (seconds)" initial={initial.maxSampleAgeMs / 1000} min={0.001} />
        </div>
        <div className="flex items-center gap-2 text-xs">
          <Checkbox id={recoveryId} checked={notifyRecovery} onCheckedChange={setNotifyRecovery} disabled={busy} />
          <label htmlFor={recoveryId}>Emit recovery events</label>
        </div>
        <Windows title="Daily quiet hours (UTC)" type="time" fields={quiet} />
        <Windows title="Maintenance windows (UTC)" type="datetime-local" fields={maintenance} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm">Save rule</Button>
          <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
        </div>
      </fieldset>
    </form>
  );
}

function NumberField({
  name, label, initial, min = 0, max,
}: {
  name: string;
  label: string;
  initial: number;
  min?: number;
  max?: number;
}) {
  return (
    <label className="flex flex-col gap-1 text-xs">
      {label}
      <Input name={name} type="number" required min={min} max={max} step="any" defaultValue={initial} />
    </label>
  );
}

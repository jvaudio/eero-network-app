import { Download, Upload } from "lucide-react";
import { useId, useRef, useState } from "react";
import { execute } from "~/app/useCommand";
import { useWrite } from "~/app/useWrite";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { RESTORE_BATCH_LIMIT } from "../../../../core/model";
import type { RecoveryItem, RecoverySnapshot, RestorePreview, RestoreResult } from "../../../../core/recovery";

const FILE_LIMIT = 1_000_000;
const statusLabels: Record<RestorePreview["rows"][number]["status"], string> = {
  add: "Can add",
  present: "Already present",
  conflict: "Conflict",
  missing_reference: "Missing reference",
  unsupported: "Unavailable",
  reference_only: "Reference only",
};
const resultLabels: Record<RestoreResult["rows"][number]["status"], string> = {
  applied: "Applied and verified",
  already_present: "Already present",
  skipped: "Skipped",
  unverified: "Read-back unverified",
  pending: "Pending",
};

function itemLabel(item: RecoveryItem): string {
  switch (item.kind) {
    case "reservation": return `Reservation · ${item.description || item.deviceMac} · ${item.ip}`;
    case "forward": return `Port forward · ${item.description} · ${item.protocol.toUpperCase()} ${item.externalPort}${item.enabled ? "" : " (off)"}`;
    case "profile": return `Profile · ${item.name}`;
    case "schedule": return `Schedule · ${item.profileName} · ${item.name} · ${item.start} to ${item.end}${item.enabled ? "" : " (off)"}`;
    case "profile_member": return `Profile member · ${item.profileName} · ${item.deviceMac}`;
    case "blocked_device": return `Blocked device · ${item.deviceMac}`;
    case "domain_entry": return `Domain list · ${item.profileName} · ${item.list === "allow" ? "Allow" : "Block"} ${item.domain}`;
    case "history": return `Activity timestamp · ${new Date(item.at).toLocaleString()}`;
  }
}

export function SettingsRecovery({ networkId, networkName }: { networkId: string; networkName: string }) {
  const title = useId();
  const historyId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [history, setHistory] = useState(false);
  const [draft, setDraft] = useState<unknown>(null);
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<RestoreResult | null>(null);
  const [note, setNote] = useState("");
  const [working, setWorking] = useState(false);
  const apply = useWrite<{ networkId: string; snapshot: unknown; selected: string[]; previewToken: string }, RestoreResult>("recovery.restore.apply", {
    confirm: { title: `Restore selected settings to ${networkName}?`, confirmLabel: "Apply selected settings" },
  });
  const outcomes = new Map(result?.rows.map((row) => [row.key, row]));

  async function download() {
    setWorking(true);
    setNote("");
    try {
      const response = await execute<RecoverySnapshot>("recovery.snapshot.export", { networkId, includeHistory: history });
      if (!response.ok) {
        setNote(response.error.message);
        return;
      }
      const saved = await window.mesh.saveFile("network-recovery.json", JSON.stringify(response.result, null, 2) + "\n");
      if (saved.status === "saved") setNote(`Saved ${saved.name}.`);
      if (saved.status === "failed") setNote(saved.message);
    } finally {
      setWorking(false);
    }
  }

  async function compare(snapshot: unknown) {
    const response = await execute<RestorePreview>("recovery.restore.preview", { networkId, snapshot });
    setResult(null);
    setSelected([]);
    setPreview(response.ok ? response.result : null);
    setNote(response.ok ? "" : response.error.message);
  }

  async function upload(file: File) {
    setWorking(true);
    setDraft(null);
    setPreview(null);
    setResult(null);
    setNote("");
    try {
      if (file.size > FILE_LIMIT) throw new Error("The snapshot is larger than 1 MB.");
      let snapshot: unknown;
      try {
        snapshot = JSON.parse(await file.text());
      } catch {
        throw new Error("Choose a valid JSON recovery snapshot.");
      }
      await compare(snapshot);
      setDraft(snapshot);
    } catch (error) {
      setNote(error instanceof Error ? error.message : "The snapshot could not be opened.");
    } finally {
      setWorking(false);
    }
  }

  async function restore() {
    if (!preview || !selected.length) return;
    const response = await apply.run({ networkId, snapshot: draft, selected, previewToken: preview.previewToken });
    if (response?.ok) setResult(response.result);
    if (response && !response.ok) setNote(response.error.message);
  }

  async function recheck() {
    setWorking(true);
    try {
      await compare(draft);
    } finally {
      setWorking(false);
    }
  }

  const busy = working || apply.running;
  const ready = selected.length > 0 && preview?.rows.every((row) => !selected.includes(row.key) || row.requires?.every((key) => selected.includes(key)) !== false);
  return (
    <Card padded className="flex flex-col gap-3" aria-labelledby={title}>
      <div>
        <h2 id={title} className="font-semibold text-sm">Settings recovery</h2>
        <p className="text-muted-foreground text-xs">
          Export reservations, port forwards, profiles, schedules and available domain lists without passwords. The file includes network identifiers and should be kept private.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void download()}><Download /> Export snapshot</Button>
        <div className="flex items-center gap-2 text-xs">
          <Checkbox id={historyId} checked={history} onCheckedChange={setHistory} disabled={busy} />
          <label htmlFor={historyId}>Include recent activity timestamps</label>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => input.current?.click()}><Upload /> Preview a snapshot…</Button>
        <input ref={input} type="file" accept=".json,application/json" className="hidden" onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) void upload(file);
        }} />
      </div>
      {note && <p role="status" className="text-muted-foreground text-xs">{note}</p>}
      {preview && (
        <>
          <p className="text-sm">Restore preview for <strong>{networkName}</strong></p>
          {preview.rows.length === 0 && <p className="text-muted-foreground text-xs">This snapshot has no settings to compare.</p>}
          {preview.rows.length > 0 && (
            <ul className="max-h-72 divide-y overflow-auto rounded-md border" aria-label="Restore preview">
              {preview.rows.map((row, index) => {
                const outcome = outcomes.get(row.key);
                return (
                  <li key={row.key} className="p-2 text-sm">
                    <div className="flex items-start gap-2">
                      {row.status === "add" && !result && <Checkbox id={`${title}-row-${index}`} className="mt-1" checked={selected.includes(row.key)} disabled={busy || !selected.includes(row.key) && selected.length >= RESTORE_BATCH_LIMIT} onCheckedChange={(checked) => {
                        setSelected((prior) => checked ? [...prior, row.key] : prior.filter((key) => key !== row.key));
                      }} />}
                      <label htmlFor={row.status === "add" && !result ? `${title}-row-${index}` : undefined}>
                        {itemLabel(row.item)}
                        <span className="block text-xs text-muted-foreground">
                          {outcome ? resultLabels[outcome.status] : statusLabels[row.status]}
                          {(outcome?.reason ?? row.reason) ? ` · ${outcome?.reason ?? row.reason}` : ""}
                        </span>
                      </label>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {!result && <Button size="sm" disabled={busy || !ready} onClick={() => void restore()}>Review and apply selected…</Button>}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void recheck()}>Refresh preview</Button>
            {!result && selected.length >= RESTORE_BATCH_LIMIT && <span className="text-xs text-muted-foreground">Apply up to {RESTORE_BATCH_LIMIT} settings at a time.</span>}
          </div>
        </>
      )}
    </Card>
  );
}

import { useRef, useState } from "react";

import { useCommand, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { SectionError } from "~/components/ui/page";
import { capabilityMessage } from "~/features/plus/capabilityMessage";
import { copyText } from "~/lib/clipboard";
import { saveTextFile } from "~/lib/saveFile";
import type { CapabilityDecision, CapabilityEvidenceSource } from "../../../../core/capabilities";
import type { DomainListPreview } from "../../../../core/domainLists";
import { PLUS_CATEGORIES, PLUS_CATEGORY_LABELS, PLUS_DOMAIN_BATCH_SIZE, PLUS_DOMAIN_MAX_TEXT_LENGTH, type PlusCategory, type PlusDomainList, type PlusProfilePolicy } from "../../../../core/plus";
import type { PlusDomainBatch } from "../../../../core/commands/plus";

type Scope = { networkId: string; profile: string };
type ResultScope = { networkId: string; profileId: string };
type Feature = { read: CapabilityDecision; write: CapabilityDecision };
type ProfileResult = ResultScope & {
  evidenceSource: CapabilityEvidenceSource;
  capabilities: { contentFilters: Feature; domainLists: Feature };
  policy: PlusProfilePolicy | null;
};
type PreviewParams = Scope & { list: PlusDomainList; text: string };
type PreviewResult = ResultScope & DomainListPreview & { list: PlusDomainList; existingText: string | null };
type ExportResult = ResultScope & { list: PlusDomainList; text: string };
type ApplyResult = { added: string[]; pending: string[]; notice: string | null };

function matches(result: ResultScope | undefined, scope: Scope) {
  return result?.networkId === scope.networkId && result.profileId === scope.profile;
}

export function PlusProfileControls({ networkId, profileId }: { networkId: string; profileId: string }) {
  const [open, setOpen] = useState(false);

  return (
    <Card>
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer px-5 py-4 text-base font-semibold focus-visible:outline-ring">eero Plus</summary>
        {open && <Controls scope={{ networkId, profile: profileId }} />}
      </details>
    </Card>
  );
}

function Controls({ scope }: { scope: Scope }) {
  const query = useQuery<ProfileResult>("plus.profile.get", scope);
  if (query.error) {
    return <SectionError what="eero Plus profile settings" error={query.error} onRetry={() => void query.refetch({ fresh: true })} />;
  }
  const data = query.data;
  if (!data || !matches(data, scope)) {
    return <p className="px-5 pb-4 text-xs text-muted-foreground" role="status">Checking access for this profile…</p>;
  }

  const { capabilities, policy } = data;
  return (
    <div className="divide-y divide-border/50 border-t border-border/50">
      {data.evidenceSource === "demo" && <p className="px-5 py-3 text-sm text-muted-foreground">Demo profile</p>}
      <Categories scope={scope} feature={capabilities.contentFilters} enabled={capabilities.contentFilters.read.state === "available" ? policy?.categories : undefined}
        refresh={() => query.refetch({ fresh: true })} />
      <Domains scope={scope} feature={capabilities.domainLists} policy={policy} />
    </div>
  );
}

function Categories({ scope, feature, enabled, refresh }: { scope: Scope; feature: Feature; enabled?: PlusCategory[]; refresh: () => Promise<unknown> }) {
  const [draft, setDraft] = useState<{ selected: PlusCategory[]; baseline: PlusCategory[] } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const save = useCommand<Scope & { categories: PlusCategory[]; expected?: PlusCategory[] }, { categories: PlusCategory[] }>("plus.categories.set");
  const selected = draft?.selected ?? enabled ?? [];
  const canSave = feature.write.state === "available" && enabled !== undefined;
  const busy = save.running || refreshing;
  const readMessage = capabilityMessage(feature.read, "Reading");
  const writeMessage = readMessage ? null : capabilityMessage(feature.write, "Editing");

  async function saveCategories() {
    if (!draft) return;
    setRefreshing(true);
    try {
      await save.run({ ...scope, categories: draft.selected, expected: draft.baseline });
      await refresh();
      setDraft(null);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <section className="space-y-3 px-5 py-4">
      <h3 className="text-sm font-medium">Content filters</h3>
      {(readMessage || writeMessage) && <p className="text-xs text-muted-foreground">{readMessage || writeMessage}</p>}
      {enabled && (
        <>
          <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">
            {PLUS_CATEGORIES.map((category) => (
              <label key={category} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={selected.includes(category)}
                  disabled={!canSave || busy}
                  onCheckedChange={(checked) => {
                    save.reset();
                    setDraft({ baseline: draft?.baseline ?? enabled, selected: checked ? [...selected, category] : selected.filter((value) => value !== category) });
                  }}
                />
                {PLUS_CATEGORY_LABELS[category]}
              </label>
            ))}
          </div>
          {canSave && <Button size="sm" variant="outline" disabled={!draft || busy} onClick={() => void saveCategories()}>Save filters</Button>}
          {canSave && draft && <Button size="sm" variant="ghost-muted" className="ms-2" disabled={busy}
            onClick={() => { setDraft(null); save.reset(); }}>Discard edits</Button>}
        </>
      )}
      {save.error && <p className="text-xs text-destructive" role="alert">{save.error.message}</p>}
      {save.result !== undefined && <p className="text-xs text-muted-foreground" role="status">Filters saved.</p>}
    </section>
  );
}

function Domains({ scope, feature, policy }: { scope: Scope; feature: Feature; policy: PlusProfilePolicy | null }) {
  const [list, setList] = useState<PlusDomainList>("block");
  const [text, setText] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewRemoval, setReviewRemoval] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const preview = useCommand<PreviewParams & { importRules: boolean }, PreviewResult>("plus.profile.preview");
  const apply = useCommand<PreviewParams, ApplyResult>("plus.domains.apply");
  const remove = useCommand<Scope & { list: PlusDomainList; domains: string[] }, PlusDomainBatch>("plus.domains.remove_batch");
  const download = useCommand<Scope & { list: PlusDomainList }, ExportResult>("plus.domains.export");
  const [savingFile, setSavingFile] = useState(false);
  const ready = matches(preview.result, scope) && preview.result?.list === list ? preview.result : undefined;
  const additions = ready?.rows.flatMap((row) => row.disposition === "add" && row.domain ? [row.domain] : []) ?? [];
  const additionCount = Math.min(PLUS_DOMAIN_BATCH_SIZE, additions.length);
  const hasBlockingRows = ready?.rows.some((row) => row.disposition === "invalid" || row.disposition === "conflict");
  const busy = preview.running || apply.running || remove.running || download.running || savingFile || fileBusy;
  const canEdit = feature.write.state === "available";
  const current = feature.read.state === "available" ? policy?.[list] : undefined;
  const selectedDomains = current?.filter((domain) => selected.has(domain)) ?? [];
  const removalBatch = selectedDomains.slice(0, PLUS_DOMAIN_BATCH_SIZE);
  const readMessage = capabilityMessage(feature.read, "Reading");
  const writeMessage = readMessage ? null : capabilityMessage(feature.write, "Editing");
  const error = fileError ?? preview.error?.message ?? ready?.error ?? apply.error?.message ?? remove.error?.message ?? download.error?.message;

  function clearResults() {
    preview.reset();
    apply.reset();
    remove.reset();
    download.reset();
    setStatus(null);
    setFileError(null);
  }

  function changeList(next: PlusDomainList) {
    clearResults();
    setSelected(new Set());
    setReviewRemoval(false);
    setList(next);
  }

  function keepImportableDomains() {
    const normalized = additions.join("\n");
    setText(normalized);
    clearResults();
    void preview.run({ ...scope, list, text: normalized, importRules: false });
  }

  async function loadList(file: File) {
    clearResults();
    if (file.size > PLUS_DOMAIN_MAX_TEXT_LENGTH) {
      setFileError("Choose a text file up to 256 KB.");
      return;
    }
    setFileBusy(true);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (text.includes("\0")) throw new Error("Invalid text file");
      setText(text);
      await preview.run({ ...scope, list, text, importRules: true });
    } catch {
      setFileError("Choose a UTF-8 text file containing domains or rules.");
    } finally {
      setFileBusy(false);
    }
  }

  async function applyChanges() {
    const result = await apply.run({ ...scope, list, text: additions.join("\n") });
    if (!result.ok) return;
    preview.reset();
    setText(result.result.pending.join("\n"));
    const { added, pending, notice } = result.result;
    const addedText = `Added ${added.length} ${added.length === 1 ? "domain" : "domains"}.`;
    const pendingText = pending.length ? " Preview the remaining domains before trying again." : "";
    setStatus([addedText + pendingText, notice].filter(Boolean).join(" "));
  }

  async function removeSelected() {
    clearResults();
    const result = await remove.run({ ...scope, list, domains: removalBatch });
    if (!result.ok) return;
    const { changed, pending, notice } = result.result;
    setSelected(new Set([...pending, ...selectedDomains.slice(PLUS_DOMAIN_BATCH_SIZE)]));
    setReviewRemoval(false);
    const removedText = `Removed ${changed.length} ${changed.length === 1 ? "domain" : "domains"}.`;
    const next = pending.length || selectedDomains.length > PLUS_DOMAIN_BATCH_SIZE ? " Review the remaining selection to continue." : "";
    setStatus([removedText + next, notice].filter(Boolean).join(" "));
  }

  async function exportList() {
    setSavingFile(true);
    try {
      const result = await download.run({ ...scope, list });
      if (result.ok && matches(result.result, scope) && result.result.list === list && result.result.text) {
        await saveTextFile(list === "block" ? "blocked-domains.txt" : "allowed-domains.txt", `${result.result.text}\n`);
      }
    } finally {
      setSavingFile(false);
    }
  }

  return (
    <section className="space-y-3 px-5 py-4">
      <h3 className="text-sm font-medium">Domain lists</h3>
      {(readMessage || writeMessage) && <p className="text-xs text-muted-foreground">{readMessage || writeMessage}</p>}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Domain list">
        <Button size="sm" variant={list === "block" ? "default" : "outline"} aria-pressed={list === "block"} disabled={busy}
          onClick={() => changeList("block")}>Blocked domains</Button>
        <Button size="sm" variant={list === "allow" ? "default" : "outline"} aria-pressed={list === "allow"} disabled={busy}
          onClick={() => changeList("allow")}>Allowed domains</Button>
        {!!current?.length && <Button size="sm" variant="outline" disabled={busy} onClick={() => void exportList()}>Export list</Button>}
      </div>
      {current?.length === 0 && <p className="text-xs text-muted-foreground">No domains on this list.</p>}
      {!!current?.length && (
        <ul className="max-h-40 divide-y divide-border/50 overflow-y-auto" aria-label="Current domains">
          {current.map((domain) => (
            <li key={domain} className="flex items-center gap-2 py-1.5">
              {canEdit && <Checkbox checked={selected.has(domain)} disabled={busy || reviewRemoval} aria-label={`Select ${domain}`}
                onCheckedChange={(checked) => setSelected((previous) => {
                  const next = new Set(previous);
                  if (checked) next.add(domain);
                  else next.delete(domain);
                  return next;
                })} />}
              <span className="min-w-0 break-all font-mono text-xs">{domain}</span>
            </li>
          ))}
        </ul>
      )}
      {canEdit && selectedDomains.length > 0 && (reviewRemoval ? (
        <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3">
          <p className="text-sm">Remove {removalBatch.length} {removalBatch.length === 1 ? "domain" : "domains"} from this profile’s {list === "block" ? "blocklist" : "allowlist"}?</p>
          <ul className="max-h-24 overflow-y-auto break-all font-mono text-xs text-muted-foreground" aria-label="Domains to remove">
            {removalBatch.map((domain) => <li key={domain}>{domain}</li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button variant="destructive" size="sm" disabled={busy} onClick={() => void removeSelected()}>Remove selected</Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setReviewRemoval(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setReviewRemoval(true)}>
          Review {removalBatch.length === selectedDomains.length ? removalBatch.length : `${removalBatch.length} of ${selectedDomains.length}`} selected
        </Button>
      ))}
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>Paste domains, hosts entries, or simple ad-block rules</span>
        <textarea value={text} rows={4} spellCheck={false} disabled={busy} placeholder="example.com"
          onChange={(event) => { setText(event.target.value); clearResults(); }}
          className="block w-full rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm text-foreground focus-visible:outline-ring" />
      </label>
      <div className="flex flex-wrap gap-2">
        <input ref={fileInput} type="file" aria-label="Choose domain list file" className="hidden" accept=".txt,.hosts,.list,.conf,text/plain"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void loadList(file);
          }} />
        <Button size="sm" variant="outline" disabled={busy} onClick={() => fileInput.current?.click()}>Import text file</Button>
        <Button size="sm" variant="outline" disabled={busy || (!text.trim() && !current?.length)}
          onClick={() => { clearResults(); void preview.run({ ...scope, list, text, importRules: true }); }}>Preview domains</Button>
        {canEdit && ready && <Button size="sm" disabled={busy || reviewRemoval || hasBlockingRows || additions.length === 0}
          onClick={() => void applyChanges()}>
          Add {additionCount} {additionCount === 1 ? "domain" : "domains"}
        </Button>}
        {hasBlockingRows && additions.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={keepImportableDomains}>
          Keep importable domains
        </Button>}
        {!!ready?.existingText && <Button size="sm" variant="outline" disabled={busy}
          onClick={() => void copyText(ready.existingText ?? "", { toast: "Copied domain list" })}>Copy current list</Button>}
      </div>
      {hasBlockingRows && <p className="text-xs text-muted-foreground">Fix the flagged rows or keep only the importable domains.</p>}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      {status && <p className="text-xs text-muted-foreground" role="status">{status}</p>}
      {ready && !ready.error && (
        <>
          {ready.existingText === null && <p className="text-xs text-muted-foreground">Preview checks the pasted domains. The current list is unavailable, so existing entries and conflicts cannot be checked.</p>}
          {ready.rows.length === 0 && <p className="text-xs text-muted-foreground" role="status">No domains to preview.</p>}
          {ready.rows.length > 0 && (
            <ol className="max-h-52 divide-y divide-border/50 overflow-y-auto" aria-label="Domain preview">
              {ready.rows.map((row, index) => (
                <li key={`${row.line}:${index}`} className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-1.5 text-xs">
                  <span className="min-w-0 break-all font-mono">{row.domain ?? row.input}</span>
                  <span className="text-muted-foreground">{row.reason}</span>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}

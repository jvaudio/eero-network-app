import { useState } from "react";

import { useCommand, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { SectionError } from "~/components/ui/page";
import { capabilityMessage } from "~/features/plus/capabilityMessage";
import { copyText } from "~/lib/clipboard";
import type { CapabilityDecision } from "../../../../core/capabilities";
import type { DomainListPreview } from "../../../../core/domainLists";
import { PLUS_CATEGORIES, type PlusCategory, type PlusDomainList, type PlusProfilePolicy } from "../../../../core/plus";

type Scope = { networkId: string; profile: string };
type ResultScope = { networkId: string; profileId: string };
type Feature = { read: CapabilityDecision; write: CapabilityDecision };
type ProfileResult = ResultScope & {
  capabilities: { contentFilters: Feature; domainLists: Feature };
  policy: PlusProfilePolicy | null;
};
type PreviewParams = Scope & { list: PlusDomainList; text: string };
type PreviewResult = ResultScope & DomainListPreview & { list: PlusDomainList; existingText: string | null };
type ApplyResult = { added: string[]; pending: string[]; notice: string | null };

const categoryLabels: Record<PlusCategory, string> = {
  adult: "Adult content",
  illegal: "Illegal content",
  violent: "Violent content",
};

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
      <Categories scope={scope} feature={capabilities.contentFilters} enabled={capabilities.contentFilters.read.state === "available" ? policy?.categories : undefined} />
      <Domains scope={scope} feature={capabilities.domainLists} policy={policy} />
    </div>
  );
}

function Categories({ scope, feature, enabled }: { scope: Scope; feature: Feature; enabled?: PlusCategory[] }) {
  const [draft, setDraft] = useState<PlusCategory[] | null>(null);
  const save = useCommand<Scope & { categories: PlusCategory[] }, { categories: PlusCategory[] }>("plus.categories.set");
  const selected = draft ?? save.result?.categories ?? enabled ?? [];
  const canSave = feature.write.state === "available" && enabled !== undefined;
  const readMessage = capabilityMessage(feature.read, "Reading");
  const writeMessage = readMessage ? null : capabilityMessage(feature.write, "Editing");

  async function saveCategories() {
    const result = await save.run({ ...scope, categories: selected });
    if (result.ok) setDraft(null);
  }

  return (
    <section className="space-y-3 px-5 py-4">
      <h3 className="text-sm font-medium">Content filters</h3>
      {(readMessage || writeMessage) && <p className="text-xs text-muted-foreground">{readMessage || writeMessage}</p>}
      {enabled && (
        <div className="flex flex-wrap items-center gap-4">
          {PLUS_CATEGORIES.map((category) => (
            <label key={category} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={selected.includes(category)}
                disabled={!canSave || save.running}
                onCheckedChange={(checked) => {
                  save.reset();
                  setDraft(checked ? [...selected, category] : selected.filter((value) => value !== category));
                }}
              />
              {categoryLabels[category]}
            </label>
          ))}
          {canSave && <Button size="sm" variant="outline" disabled={!draft || save.running} onClick={() => void saveCategories()}>Save filters</Button>}
        </div>
      )}
      {save.error && <p className="text-xs text-destructive" role="alert">{save.error.message}</p>}
      {save.result !== undefined && <p className="text-xs text-muted-foreground" role="status">Filters saved.</p>}
    </section>
  );
}

function Domains({ scope, feature, policy }: { scope: Scope; feature: Feature; policy: PlusProfilePolicy | null }) {
  const [list, setList] = useState<PlusDomainList>("block");
  const [text, setText] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const preview = useCommand<PreviewParams, PreviewResult>("plus.profile.preview");
  const apply = useCommand<PreviewParams, ApplyResult>("plus.domains.apply");
  const remove = useCommand<Scope & { list: PlusDomainList; domain: string }>("plus.domains.remove");
  const ready = matches(preview.result, scope) && preview.result?.list === list ? preview.result : undefined;
  const additions = ready?.rows.flatMap((row) => row.disposition === "add" && row.domain ? [row.domain] : []) ?? [];
  const hasBlockingRows = ready?.rows.some((row) => row.disposition === "invalid" || row.disposition === "conflict");
  const busy = preview.running || apply.running || remove.running;
  const canEdit = feature.write.state === "available";
  const current = feature.read.state === "available" ? policy?.[list] : undefined;
  const readMessage = capabilityMessage(feature.read, "Reading");
  const writeMessage = readMessage ? null : capabilityMessage(feature.write, "Editing");
  const error = preview.error?.message ?? ready?.error ?? apply.error?.message ?? remove.error?.message;

  function clearResults() {
    preview.reset();
    apply.reset();
    remove.reset();
    setStatus(null);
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

  async function removeDomain(domain: string) {
    clearResults();
    const result = await remove.run({ ...scope, list, domain });
    if (result.ok) setStatus(`Removed ${domain}.`);
  }

  return (
    <section className="space-y-3 px-5 py-4">
      <h3 className="text-sm font-medium">Domain lists</h3>
      {(readMessage || writeMessage) && <p className="text-xs text-muted-foreground">{readMessage || writeMessage}</p>}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Domain list">
        <Button size="sm" variant={list === "block" ? "default" : "outline"} aria-pressed={list === "block"} disabled={busy}
          onClick={() => { clearResults(); setList("block"); }}>Blocked domains</Button>
        <Button size="sm" variant={list === "allow" ? "default" : "outline"} aria-pressed={list === "allow"} disabled={busy}
          onClick={() => { clearResults(); setList("allow"); }}>Allowed domains</Button>
      </div>
      {current?.length === 0 && <p className="text-xs text-muted-foreground">No domains on this list.</p>}
      {!!current?.length && (
        <ul className="max-h-40 divide-y divide-border/50 overflow-y-auto" aria-label="Current domains">
          {current.map((domain) => (
            <li key={domain} className="flex items-center justify-between gap-2 py-1.5">
              <span className="min-w-0 break-all font-mono text-xs">{domain}</span>
              {canEdit && <Button size="xs" variant="outline" disabled={busy} aria-label={`Remove ${domain}`}
                onClick={() => void removeDomain(domain)}>Remove</Button>}
            </li>
          ))}
        </ul>
      )}
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>Enter one domain per line</span>
        <textarea value={text} rows={4} spellCheck={false} disabled={busy} placeholder="example.com"
          onChange={(event) => { setText(event.target.value); clearResults(); }}
          className="block w-full rounded-md border border-input bg-background px-2 py-1.5 font-mono text-sm text-foreground focus-visible:outline-ring" />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || (!text.trim() && !current?.length)}
          onClick={() => { clearResults(); void preview.run({ ...scope, list, text }); }}>Preview domains</Button>
        {canEdit && ready && <Button size="sm" disabled={busy || hasBlockingRows || additions.length === 0}
          onClick={() => void applyChanges()}>
          Add {additions.length} {additions.length === 1 ? "domain" : "domains"}
        </Button>}
        {!!ready?.existingText && <Button size="sm" variant="outline" disabled={busy}
          onClick={() => void copyText(ready.existingText ?? "", { toast: "Copied domain list" })}>Copy current list</Button>}
      </div>
      {hasBlockingRows && <p className="text-xs text-muted-foreground">Resolve invalid or conflicting rows before adding domains.</p>}
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
      {status && <p className="text-xs text-muted-foreground" role="status">{status}</p>}
      {ready && !ready.error && (
        <>
          {ready.existingText === null && <p className="text-xs text-muted-foreground">Preview checks the pasted domains. The current list is unavailable, so existing entries and conflicts cannot be checked.</p>}
          {ready.rows.length > 0 && (
            <ol className="max-h-52 divide-y divide-border/50 overflow-y-auto" aria-label="Domain preview">
              {ready.rows.map((row) => (
                <li key={row.line} className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-1.5 text-xs">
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

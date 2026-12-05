import { useState, type FormEvent, type ReactNode } from "react";

import type { PageProps } from "~/app/routes";
import { useCommand, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card, CardLink, Empty } from "~/components/ui/card";
import { ConfirmDialog } from "~/components/ui/confirm";
import { Input } from "~/components/ui/input";
import { SectionError } from "~/components/ui/page";
import { Status, type StatusTone } from "~/components/ui/status";
import { TextLink } from "~/components/ui/text-link";
import { TopBarTitle, useTopBarPollEvery } from "~/features/shell/TopBar";
import type { AlertRule } from "../../../../core/ops/alerts";
import type { DeliveryResult } from "../../../../core/ops/delivery";
import type { SiteOperations } from "../../../../core/ops/operations";
import type { SiteHealthReading, SiteHealthSummary } from "../../../../core/ops/sites";
import { POLL } from "../../../../core/poll";
import { metricLabel, RuleForm } from "./RuleForm";
import { SiteInventory } from "./SiteInventory";

type SiteDetail = Awaited<ReturnType<SiteOperations["detail"]>>;
type DeliveryKind = "webhook" | "syslog";

const health: Record<SiteHealthSummary["health"], { tone: StatusTone; label: string }> = {
  healthy: { tone: "success", label: "Healthy" },
  degraded: { tone: "warning", label: "Degraded" },
  offline: { tone: "destructive", label: "Offline" },
  unknown: { tone: "muted", label: "Unknown" },
};
const freshness: Record<SiteHealthSummary["freshness"], { tone: StatusTone; label: string }> = {
  current: { tone: "success", label: "Current" },
  stale: { tone: "warning", label: "Stale" },
  unavailable: { tone: "muted", label: "Unavailable" },
  pending: { tone: "muted", label: "Waiting for first poll" },
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const deliveryLabel = { webhook: "Webhook", syslog: "Syslog" } as const;
const deliveryStatus: Record<DeliveryResult["status"], string> = {
  delivered: "Delivered",
  disabled: "Disabled",
  denied: "Delivery denied",
  invalid_destination: "Invalid destination",
  invalid_event: "Invalid event",
  failed: "Delivery failed",
};

export function SitesPage({ params }: PageProps) {
  useTopBarPollEvery(POLL.network);
  return params.siteId === undefined ? <SitesOverview /> : <SitePage key={params.siteId} siteId={params.siteId} />;
}

function SitesOverview() {
  const sites = useQuery<SiteHealthSummary[]>("ops.sites.list", undefined, { poll: true });
  return (
    <>
      <TopBarTitle>Sites</TopBarTitle>
      <h1 className="mb-4 text-[28px] font-semibold tracking-tight">Site health</h1>
      {sites.error ? (
        <SectionError what="site health" error={sites.error} onRetry={() => void sites.refetch({ fresh: true })} />
      ) : sites.data === undefined ? (
        <Empty role="status">Loading sites…</Empty>
      ) : sites.data.length === 0 ? (
        <Card><Empty>No authorized sites are available.</Empty></Card>
      ) : (
        <ul className="grid items-start gap-3 sm:grid-cols-2">
          {sites.data.map((site) => {
            const path = `/sites/${encodeURIComponent(site.id)}`;
            return (
              <li key={site.id} className="min-w-0">
                <Card padded to={path} className="flex flex-col gap-3">
                  <h2 className="font-semibold"><CardLink to={path} className="block">{site.name}</CardLink></h2>
                  <SiteSummary site={site} />
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function Timestamp({ value }: { value: number }) {
  return <time dateTime={new Date(value).toISOString()}>{dateFormat.format(value)}</time>;
}

function SiteSummary({ site }: { site: SiteHealthSummary }) {
  const status = health[site.health];
  const age = freshness[site.freshness];
  return (
    <dl className="grid grid-cols-2 gap-3 text-xs tabular-nums">
      <Fact label="Health"><Status tone={status.tone}>{status.label}</Status></Fact>
      <Fact label="Freshness"><Status tone={age.tone}>{age.label}</Status></Fact>
      <Fact label="Last successful poll">
        {site.lastSuccessfulPoll === null ? "Never" : <Timestamp value={site.lastSuccessfulPoll} />}
      </Fact>
      <Fact label="Firmware">{site.firmware ?? "Unavailable"}</Fact>
      <Fact label="Recent incidents">{site.recentIncidents?.length ?? "Unavailable"}</Fact>
      <Fact label="Problems">{site.problems?.length ?? "Unavailable"}</Fact>
      {site.upstream ? (
        <Fact label="UniFi device health">
          <Status tone={health[site.upstream.health].tone}>{health[site.upstream.health].label}</Status>
        </Fact>
      ) : null}
    </dl>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="mt-1 wrap-break-word">{children}</dd>
    </div>
  );
}

function SitePage({ siteId }: { siteId: string }) {
  const query = useQuery<SiteDetail>("ops.site.get", { siteId }, { poll: true });
  const detail = query.error ? undefined : query.data;
  return (
    <>
      <TopBarTitle>Sites</TopBarTitle>
      <div className="flex flex-col gap-5">
        <TextLink to="/sites" className="self-start text-xs">All sites</TextLink>
        {query.error ? (
          <SectionError what="this site" error={query.error} onRetry={() => void query.refetch({ fresh: true })} />
        ) : detail?.site ? (
          <>
            <h1 className="wrap-break-word text-[28px] font-semibold tracking-tight">{detail.site.name}</h1>
            <Card padded><SiteSummary site={detail.site} /></Card>
            {detail.canReadInventory ? <SiteInventory siteId={siteId} /> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <SiteIssues title="Recent incidents" items={detail.site.recentIncidents} />
              <SiteIssues title="Problems" items={detail.site.problems} />
            </div>
            <AlertRules siteId={siteId} detail={detail} refresh={() => query.refetch({ fresh: true })} />
            <section aria-label="Alert history">
              <h2 className="mb-3 text-base font-semibold">Alert history</h2>
              <Card>
                {detail.events.length ? (
                  <ul className="divide-y divide-border/50">
                    {detail.events.map((event) => (
                      <li key={event.id} className="flex flex-wrap justify-between gap-2 px-5 py-3 text-xs">
                        <span>{metricLabel[event.metric]} · {event.kind === "breach" ? "Breach" : "Recovery"}</span>
                        <span className="text-muted-foreground"><Timestamp value={event.at} /></span>
                      </li>
                    ))}
                  </ul>
                ) : <Empty>No alert events.</Empty>}
              </Card>
            </section>
            <Delivery siteId={siteId} detail={detail} refresh={() => query.refetch({ fresh: true })} />
          </>
        ) : (
          <Empty role="status">{detail ? "Site health is unavailable." : "Loading site…"}</Empty>
        )}
      </div>
    </>
  );
}

function SiteIssues({
  title, items,
}: {
  title: string;
  items: SiteHealthReading["problems"];
}) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-base font-semibold">{title}</h2>
      <Card>
        {items?.length ? (
          <ul className="divide-y divide-border/50">
            {items.map((item) => (
              <li key={item.id} className="flex flex-wrap justify-between gap-2 wrap-break-word px-5 py-3 text-xs">
                <span>{item.label}</span>
                {item.at === undefined ? null : <span className="text-muted-foreground"><Timestamp value={item.at} /></span>}
              </li>
            ))}
          </ul>
        ) : <Empty>{items === null ? "Data unavailable." : "None reported."}</Empty>}
      </Card>
    </section>
  );
}

type SiteControls = { siteId: string; detail: SiteDetail; refresh: () => Promise<unknown> };

function AlertRules({ siteId, detail, refresh }: SiteControls) {
  const [editor, setEditor] = useState<AlertRule | null>();
  const [pending, setPending] = useState(false);
  const save = useCommand<{ rule: AlertRule }>("ops.rule.set");
  const remove = useCommand<{ siteId: string; ruleId: string }>("ops.rule.remove");
  const acknowledge = useCommand<{ siteId: string; ruleId: string; incidentId: string }>("ops.incident.acknowledge");
  const error = save.error ?? remove.error ?? acknowledge.error;
  const canManage = detail.canManageAlerts && error?.code !== "access_denied" && error?.code !== "not_signed_in";

  async function update(action: () => ReturnType<typeof save.run>, closeEditor = false) {
    save.reset();
    remove.reset();
    acknowledge.reset();
    setPending(true);
    try {
      const result = await action();
      if (result.ok || result.error.code === "access_denied" || result.error.code === "not_signed_in") {
        await refresh();
      }
      if (result.ok && closeEditor) setEditor(undefined);
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label="Alert rules" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Alert rules</h2>
        {canManage && editor === undefined ? (
          <Button variant="outline" size="sm" disabled={pending} onClick={() => setEditor(null)}>Add rule</Button>
        ) : null}
      </div>
      {error ? <p role="alert" className="text-xs text-foreground">{error.message}</p> : null}
      {detail.rules.length ? (
        <Card>
          <ul className="divide-y divide-border/50">
            {detail.rules.map(({ rule, incident }) => (
              <li key={rule.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                <div className="flex flex-col gap-1">
                  <span className="font-medium">{metricLabel[rule.metric]}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    Breach ≥ {rule.threshold} for {rule.durationMs / 1000}s · Recovery ≤ {rule.recoveryThreshold}
                  </span>
                  {incident ? (
                    <Status tone={incident.acknowledged ? "info" : "warning"}>
                      {incident.acknowledged ? "Acknowledged" : "Open incident"}
                    </Status>
                  ) : null}
                </div>
                {canManage ? (
                  <div className="flex flex-wrap gap-2">
                    {incident && !incident.acknowledged ? (
                      <Button variant="outline" size="sm" disabled={pending}
                        onClick={() => void update(() => acknowledge.run({ siteId, ruleId: rule.id, incidentId: incident.id }))}>
                        Acknowledge
                      </Button>
                    ) : null}
                    <Button variant="outline" size="sm" disabled={pending}
                      onClick={() => { save.reset(); setEditor(rule); }}>Edit</Button>
                    <Button variant="ghost" size="sm" disabled={pending}
                      onClick={() => void update(() => remove.run({ siteId, ruleId: rule.id }), editor?.id === rule.id)}>
                      Remove
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : <Card><Empty>No alert rules for this site.</Empty></Card>}
      {canManage && editor !== undefined ? (
        <Card padded>
          <RuleForm key={editor?.id ?? "new"} siteId={siteId} rule={editor} busy={pending}
            onCancel={() => { save.reset(); setEditor(undefined); }}
            onSave={(rule) => void update(() => save.run({ rule }), true)} />
        </Card>
      ) : null}
    </section>
  );
}

type DeliveryChange = { siteId: string; kind: DeliveryKind; endpoint: string | null; confirm?: true };
const deliveryKinds = ["webhook", "syslog"] as const;

function Delivery({ siteId, detail, refresh }: SiteControls) {
  const [ask, setAsk] = useState<{ kind: DeliveryKind; endpoint: string } | null>(null);
  const [pending, setPending] = useState(false);
  const command = useCommand<DeliveryChange>("ops.delivery.set");
  const denied = command.error?.code === "access_denied" || command.error?.code === "not_signed_in";
  const canConfigure = detail.canConfigureDelivery && !denied;

  async function change(kind: DeliveryKind, endpoint: string | null) {
    setPending(true);
    try {
      const result = await command.run({ siteId, kind, endpoint, ...(endpoint === null ? {} : { confirm: true }) });
      if (result.ok || result.error.code === "access_denied" || result.error.code === "not_signed_in") {
        await refresh();
      }
    } finally {
      setPending(false);
    }
  }

  function confirm(event: FormEvent<HTMLFormElement>, kind: DeliveryKind) {
    event.preventDefault();
    const endpoint = String(new FormData(event.currentTarget).get("endpoint")).trim();
    if (endpoint) {
      command.reset();
      setAsk({ kind, endpoint });
    }
    event.currentTarget.reset();
  }

  return (
    <section aria-label="Alert delivery" className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">Alert delivery</h2>
      {command.error ? (
        <p role="alert" className="text-xs">
          {denied ? "This site’s delivery settings are unavailable to you." : "Delivery settings could not be saved. Check the host allowlist and endpoint format."}
        </p>
      ) : null}
      <Card>
        <ul className="divide-y divide-border/50">
          {deliveryKinds.map((kind) => {
            const entry = detail.delivery.find((item) => item.kind === kind);
            const result = entry?.result;
            return (
              <li key={kind} className="flex flex-col gap-2 px-5 py-3">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="font-medium">{deliveryLabel[kind]}</h3>
                  <span className="text-xs text-muted-foreground">
                    {entry ? result ? `Enabled · ${deliveryStatus[result.status]} · ${result.attempts} attempts` : "Enabled · No delivery yet" : "Off"}
                  </span>
                </div>
                {canConfigure ? (
                  <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => confirm(event, kind)}>
                    <label className="flex min-w-0 grow basis-48 flex-col gap-1 text-xs">
                      Allowlisted {deliveryLabel[kind].toLowerCase()} endpoint
                      <Input name="endpoint" type="url" required autoComplete="off" spellCheck={false} disabled={pending} />
                    </label>
                    <Button type="submit" size="sm" disabled={pending}>{entry ? "Change destination" : "Enable"}</Button>
                    {entry ? (
                      <Button type="button" size="sm" variant="outline" disabled={pending}
                        onClick={() => void change(kind, null)}>Disable</Button>
                    ) : null}
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Card>
      <ConfirmDialog
        ask={ask && canConfigure ? {
          title: `Enable ${deliveryLabel[ask.kind].toLowerCase()} delivery?`,
          message: `Send redacted alert events from ${detail.site?.name ?? "this site"} to the configured destination. You can disable delivery at any time.`,
          confirmLabel: "Enable delivery",
        } : null}
        onAnswer={(approved) => {
          if (approved && ask && canConfigure) void change(ask.kind, ask.endpoint);
          setAsk(null);
        }}
      />
    </section>
  );
}

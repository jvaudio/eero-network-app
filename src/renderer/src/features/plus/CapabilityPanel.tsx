import { useState } from "react";

import { useCommand, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { SectionError } from "~/components/ui/page";
import type { CapabilityFeature } from "../../../../core/capabilities";
import { formatBytes } from "../../../../core/format";
import type { UsageSeries } from "../../../../core/model";
import type { PlusNetworkStatus } from "../../../../core/plus";
import { ExtendedUsageSection } from "./ExtendedUsageSection";
import { RadioHistorySection } from "./RadioHistorySection";
import { capabilityMessage } from "./capabilityMessage";

const SECURITY_LABELS = { advancedSecurity: "Advanced Security", adBlocking: "Ad Blocking" } as const;
const READ_ONLY_LABELS = {
  ddns: "Dynamic DNS",
  backupInternet: "Hotspot Backup",
} as const;

export function CapabilityPanel({ networkId }: { networkId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Card>
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer px-5 py-4 text-base font-semibold focus-visible:outline-ring">eero Plus and usage</summary>
        {open && <CapabilityDetails networkId={networkId} />}
      </details>
    </Card>
  );
}

function CapabilityDetails({ networkId }: { networkId: string }) {
  const query = useQuery<PlusNetworkStatus>("plus.network.get", { networkId });
  if (query.error) return <SectionError what="network capability status" error={query.error} onRetry={() => void query.refetch({ fresh: true })} />;
  const data = query.data;
  if (!data || data.networkId !== networkId) return <p className="px-5 pb-4 text-sm text-muted-foreground" role="status">Checking network capabilities…</p>;

  return (
    <div className="divide-y divide-border/50 border-t border-border/50">
      {data.evidenceSource === "demo" && <p className="px-5 py-3 text-sm text-muted-foreground">Demo network</p>}
      <UsageStatus data={data} />
      {(Object.entries(SECURITY_LABELS) as [keyof typeof SECURITY_LABELS, string][]).map(([feature, label]) => (
        <SecurityStatus key={feature} data={data} feature={feature} label={label} onRefresh={() => void query.refetch({ fresh: true })} />
      ))}
      <ExtendedUsageSection networkId={networkId} eligibility={data.features.historicalUsage.read} />
      <dl className="grid gap-4 px-5 py-4 sm:grid-cols-2">
        {(Object.entries(READ_ONLY_LABELS) as [keyof typeof READ_ONLY_LABELS, string][]).map(([feature, label]) => {
          const enabled = data.settings[feature];
          return <div key={feature}>
            <dt className="text-sm font-medium">{label}</dt>
            <dd className="text-xs text-muted-foreground">{enabled === null ? capabilityMessage(data.features[feature].read, "Reading") ?? "Available" : enabled ? "Enabled" : "Disabled"}</dd>
            {enabled !== null && <dd className="mt-1 text-xs text-muted-foreground">
              {feature === "backupInternet" ? "Configured setting" : "Read-only setting"}
            </dd>}
          </div>;
        })}
      </dl>
      <RadioHistorySection networkId={networkId} eligibility={data.features.radioAnalytics.read} />
    </div>
  );
}

function UsageStatus({ data }: { data: PlusNetworkStatus }) {
  const read = data.features.usage.read;
  const query = useQuery<UsageSeries>("usage.get", { networkId: data.networkId, scope: "network", range: "day" }, {
    enabled: read.state === "available",
  });
  const usage = query.data?.points.length ? query.data.total : null;
  return (
    <section className="space-y-2 px-5 py-4">
      <h3 className="text-sm font-medium">Network data usage</h3>
      {read.state === "available" ? (
        <>
          <p className="text-xs text-muted-foreground">Last 24 hours · {data.evidenceSource === "demo" ? "Demo data" : "eero WAN data"}</p>
          {usage && !query.error ? (
            <p className="text-sm tabular-nums">{formatBytes(usage.down)} download · {formatBytes(usage.up)} upload</p>
          ) : <p className="text-xs text-muted-foreground" role="status">{query.loading ? "Loading usage…" : "Usage data is unavailable for this window."}</p>}
        </>
      ) : <p className="text-xs text-muted-foreground">{capabilityMessage(read, "Reading")}</p>}
    </section>
  );
}

function SecurityStatus({
  data, feature, label, onRefresh,
}: {
  data: PlusNetworkStatus;
  feature: Extract<CapabilityFeature, keyof typeof SECURITY_LABELS>;
  label: string;
  onRefresh: () => void;
}) {
  const write = useCommand<{ networkId: string; feature: typeof feature; enabled: boolean }>("plus.security.set");
  const enabled = data.settings[feature];
  const { read, write: permission } = data.features[feature];
  const demo = data.evidenceSource === "demo";
  const readMessage = enabled === null && read.state === "available" ? "eero didn’t report a setting." : capabilityMessage(read, "Reading");
  const message = readMessage ?? (demo ? capabilityMessage(permission, "Editing") : "Read-only status from eero");

  async function toggle(current: boolean) {
    const result = await write.run({ networkId: data.networkId, feature, enabled: !current });
    if (result.ok) onRefresh();
  }

  return (
    <section className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
      <div>
        <h3 className="text-sm font-medium">{label}</h3>
        {enabled !== null && <p className="text-xs text-muted-foreground">{enabled ? "Enabled" : "Disabled"}</p>}
        {message && <p className="text-xs text-muted-foreground">{message}</p>}
        {write.error && <p className="text-xs text-destructive" role="alert">{write.error.message}</p>}
      </div>
      {demo && permission.state === "available" && enabled !== null && (
        <Button size="xs" variant="outline" disabled={write.running} onClick={() => void toggle(enabled)}>
          {enabled ? "Disable" : "Enable"} {label}
        </Button>
      )}
    </section>
  );
}

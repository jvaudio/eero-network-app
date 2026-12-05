import { useState } from "react";
import { execute, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import type { WanDesktopStatus } from "../../../../core/commands/wanProbe";

const STATUS: Record<WanDesktopStatus["state"], string> = {
  off: "Off",
  "monitoring-paused": "Enable local monitoring to start sampling",
  "awaiting-sample": "Waiting for the first verified sample",
  sampling: "Recent measurements available",
  "binding-unavailable": "The local gateway no longer matches the verified LAN",
  "sample-unavailable": "A recent probe measurement is unavailable",
};

export function DesktopProbeControls({ networkId, onChange }: { networkId: string; onChange: () => void }) {
  const status = useQuery<WanDesktopStatus>("wan.probe.get", { networkId }, { poll: true });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const data = status.data;
  if (data?.networkId !== networkId || (!data.canConfigure && !data.configured)) return null;

  async function configure(enabled: boolean) {
    setWorking(true);
    setError("");
    try {
      const result = await execute("wan.probe.set", { networkId, enabled });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      await status.refetch();
      onChange();
    } finally {
      setWorking(false);
    }
  }

  return (
    <Card padded>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-[65ch]">
          <h3 className="font-medium">Desktop probes</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            With monitoring enabled, this desktop checks the local gateway, Cloudflare, Google, Quad9 DNS and eero reachability once per minute on the verified LAN. Public checks are credential-free.
          </p>
          <p role="status" className="mt-2 text-xs font-medium">{STATUS[data.state]}</p>
        </div>
        {data.canConfigure ? (
          <div className="flex flex-wrap gap-2">
            {data.configured ? (
              <Button size="sm" variant="outline" disabled={working} onClick={() => void configure(false)}>Turn off probes</Button>
            ) : null}
            <Button size="sm" variant="outline" disabled={working} onClick={() => void configure(true)}>
              {data.configured ? "Verify LAN again" : "Verify LAN and enable"}
            </Button>
          </div>
        ) : null}
      </div>
      {error ? <p role="alert" className="mt-2 text-xs text-destructive">{error}</p> : null}
    </Card>
  );
}

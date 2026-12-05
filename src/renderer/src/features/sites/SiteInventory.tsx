import { useCommand } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { SectionError } from "~/components/ui/page";
import type { SiteOperations } from "../../../../core/ops/operations";
import type { MixedProviderSnapshot } from "../../../../core/providers/mixedSite";

type InventoryResult = Awaited<ReturnType<SiteOperations["inventory"]>>;
type InventoryFeed<Row> = { state: "available"; value: Row[]; readCompletedAt: string }
  | { state: "unavailable"; reason: string };
type Row = { id: string; name: string; status: string };

const uniFiSkipped = {
  mode_unknown: "Waiting for the eero operating mode.",
  not_bridged: "UniFi pairing is supported for bridged eero sites.",
  not_paired: "This site has no UniFi pairing.",
  binding_unavailable: "The host pairing is unavailable.",
} satisfies Record<Extract<MixedProviderSnapshot["unifi"], { state: "not_read" }>["reason"], string>;

function InventoryList<T>({ title, feed, row, open }: {
  title: string;
  feed: InventoryFeed<T>;
  row: (value: T) => Row;
  open?: boolean;
}) {
  if (feed.state === "unavailable") {
    return <p className="text-xs text-muted-foreground">{title} unavailable · {feed.reason.replaceAll("_", " ")}</p>;
  }
  return (
    <details open={open} className="text-xs">
      <summary className="cursor-pointer py-1">{title} · {feed.value.length}</summary>
      <ul className="divide-y divide-border/50">
        {feed.value.map(row).map(({ id, name, status }) => (
          <li key={id} className="flex flex-wrap justify-between gap-x-4 py-1.5">
            <span className="wrap-break-word">{name}</span>
            <span className="capitalize text-muted-foreground">{status}</span>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        Read at <time dateTime={feed.readCompletedAt}>{new Date(feed.readCompletedAt).toLocaleTimeString()}</time>
      </p>
    </details>
  );
}

export function SiteInventory({ siteId }: { siteId: string }) {
  const { result, run, running, error } = useCommand<{ siteId: string }, InventoryResult>("ops.site.inventory");
  const read = () => void run({ siteId });
  const snapshot = !running && result?.state === "available" ? result.snapshot : undefined;

  return (
    <section aria-label="Inventory" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Inventory</h2>
        <Button variant="outline" size="sm" disabled={running} onClick={read}>
          {running ? "Reading inventory…" : result ? "Refresh inventory" : "Read inventory"}
        </Button>
      </div>
      {error ? <SectionError what="site inventory" error={error} onRetry={read} /> : null}
      {!running && result?.state === "unavailable" ? <p role="status" className="text-xs text-muted-foreground">Site inventory is unavailable.</p> : null}
      {snapshot ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Card padded className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold">eero</h3>
            <InventoryList title="Mesh nodes" feed={snapshot.eero.nodes}
              row={node => ({ id: node.id, name: node.location, status: node.status })} />
            <InventoryList title="Clients" feed={snapshot.eero.clients}
              row={client => ({ id: client.id, name: client.name, status: client.connected ? "Connected" : "Offline" })} />
          </Card>
          <Card padded className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold">UniFi</h3>
            {snapshot.unifi.state === "not_read" ? (
              <p className="text-xs text-muted-foreground">{uniFiSkipped[snapshot.unifi.reason]}</p>
            ) : (
              <>
                <InventoryList title="Adopted devices" feed={snapshot.unifi.devices} open
                  row={node => ({ id: node.id, name: node.name, status: node.status })} />
                <InventoryList title="Connected clients" feed={snapshot.unifi.clients}
                  row={client => ({ id: client.id, name: client.name, status: client.type.toLowerCase() })} />
              </>
            )}
          </Card>
        </div>
      ) : null}
    </section>
  );
}

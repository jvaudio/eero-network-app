import { useId, useMemo, useState } from "react";

import { Button } from "~/components/ui/button";
import { Status } from "~/components/ui/status";
import { cn } from "~/lib/utils";
import { formatCount } from "../../../../core/format";
import type { NetworkTopologySnapshot } from "../../../../core/networkTopology";
import { groupNetworkMap, type NetworkMapGroup } from "./networkMapLayout";
import { topologyCaption, topologyIcon, topologyStatus } from "./nodePresentation";

type NodeActions = {
  selectedId: string | null;
  onInspect: (id: string, anchor: HTMLElement) => void;
  onPreview: (id: string, anchor: HTMLElement, source: "pointer" | "focus") => void;
  onPreviewLeave: (id: string, source: "pointer" | "focus") => void;
};

type Props = NodeActions & {
  snapshot: NetworkTopologySnapshot;
  includedIds: ReadonlySet<string> | null;
  inventoryLoading: boolean;
};

const INITIAL_CLIENTS = 12;

function nodeEvents(id: string, actions: NodeActions): React.ComponentProps<"button"> {
  return {
    type: "button",
    "aria-pressed": actions.selectedId === id,
    onClick: (event) => actions.onInspect(id, event.currentTarget),
    onPointerEnter: (event) => {
      if (event.pointerType !== "touch") actions.onPreview(id, event.currentTarget, "pointer");
    },
    onPointerLeave: (event) => {
      if (event.pointerType !== "touch") actions.onPreviewLeave(id, "pointer");
    },
    onFocus: (event) => actions.onPreview(id, event.currentTarget, "focus"),
    onBlur: () => actions.onPreviewLeave(id, "focus"),
  };
}

function MapCard({ group, wide, filtered, inventoryLoading, actions }: {
  group: NetworkMapGroup; wide?: boolean; filtered: boolean; inventoryLoading: boolean; actions: NodeActions;
}) {
  const { node, clients, upstream } = group;
  const Icon = topologyIcon(node);
  const selected = actions.selectedId === node.id;
  const selectedClient = clients.find((client) => client.id === actions.selectedId);
  const containsSelection = selected || selectedClient !== undefined;
  const listId = useId();
  const [showAll, setShowAll] = useState(false);
  const canExpand = !filtered && clients.length > INITIAL_CLIENTS;
  const visibleClients = canExpand && !showAll ? clients.slice(0, INITIAL_CLIENTS) : clients;
  if (canExpand && !showAll && selectedClient && !visibleClients.includes(selectedClient)) {
    visibleClients[INITIAL_CLIENTS - 1] = selectedClient;
  }
  const countLabel = `${formatCount(clients.length)} ${clients.length === 1 ? "device" : "devices"}`;
  const role = node.kind === "eero" ? node.role : null;
  const status = node.kind === "eero" ? topologyStatus(node) : null;
  const connection = upstream ? `Via ${upstream}` : node.link.reason;
  const name = <><Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 wrap-anywhere">{node.label}</span></>;

  return (
    <article aria-label={node.label} className={cn("min-w-0 rounded-xl border border-border/60 bg-card/40",
      wide && "@container", containsSelection && "border-muted-foreground/60")}>
      <div className={cn("flex min-w-0 flex-col", wide && "@3xl:grid @3xl:grid-cols-[12rem_minmax(0,1fr)]")}>
        <div className={cn("min-w-0 px-3 py-2.5", wide && "@3xl:border-e @3xl:border-border/60")}>
          <h3 className="text-sm font-semibold">
            {node.kind === "eero" ? (
              <button {...nodeEvents(node.id, actions)} data-topology-node={node.id}
                className={cn("flex min-h-8 w-full items-center gap-2 rounded-md px-1.5 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring", selected && "bg-accent")}>
                {name}
              </button>
            ) : <span className="flex min-h-8 items-center gap-2 px-1.5">{name}</span>}
          </h3>
          <div className="space-y-0.5 px-1.5 text-xs text-muted-foreground">
            {role && <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">{role}{status && <Status tone={status.tone}>{status.label}</Status>}</div>}
            {connection && <div className="wrap-anywhere">{connection}</div>}
            <div className="tabular-nums">{inventoryLoading ? "Loading devices…" : countLabel}</div>
          </div>
        </div>
        {clients.length > 0 ? (
          <div className={cn("min-w-0 border-t border-border/60 p-2", wide && "@3xl:border-t-0")}>
            <ul id={listId} aria-label={node.kind === "eero" ? `Devices connected to ${node.label}` : node.label}
              className={cn("grid min-w-0 gap-0.5", wide && "grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))]")}>
              {visibleClients.map((client) => {
                const ClientIcon = topologyIcon(client);
                const caption = topologyCaption(client);
                const clientStatus = topologyStatus(client);
                return (
                  <li key={client.id} className="min-w-0">
                    <button {...nodeEvents(client.id, actions)} data-topology-node={client.id}
                      aria-label={[client.label, caption].filter(Boolean).join(", ")}
                      className={cn("flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-start text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring", actions.selectedId === client.id && "bg-accent font-semibold")}>
                      <ClientIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 wrap-anywhere">{client.label}</span>
                      {clientStatus.label !== "Connected" && node.kind === "eero" && <Status tone={clientStatus.tone} className="ms-auto">{clientStatus.label}</Status>}
                    </button>
                  </li>
                );
              })}
            </ul>
            {canExpand && (
              <Button variant="ghost-muted" size="sm" className="mt-1" aria-controls={listId} aria-expanded={showAll}
                aria-label={showAll ? `Show fewer devices for ${node.label}` : `Show ${formatCount(clients.length - INITIAL_CLIENTS)} more devices for ${node.label}`}
                onClick={() => setShowAll((expanded) => !expanded)}>
                {showAll ? "Show fewer" : `Show ${formatCount(clients.length - INITIAL_CLIENTS)} more`}
              </Button>
            )}
          </div>
        ) : !inventoryLoading && (
          <p className={cn("border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground", wide && "@3xl:self-center @3xl:border-t-0")}>
            {filtered ? "No matching devices" : "No devices connected"}
          </p>
        )}
      </div>
    </article>
  );
}

export function NetworkMapOverview({ snapshot, includedIds, inventoryLoading, ...actions }: Props) {
  const { gateways, meshNodes, unattached } = useMemo(() => groupNetworkMap(snapshot, includedIds), [snapshot, includedIds]);
  const cardProps = { filtered: includedIds !== null, inventoryLoading, actions };
  return (
    <section aria-label="Devices grouped by eero" className="space-y-4">
      {gateways.map((group) => <MapCard key={group.node.id} group={group} wide {...cardProps} />)}
      {meshNodes.length > 0 && (
        <section aria-label="Mesh nodes" className="space-y-2">
          <h2 className="text-sm font-semibold">Mesh nodes</h2>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] items-start gap-3">
            {meshNodes.map((group) => <MapCard key={group.node.id} group={group} {...cardProps} />)}
          </div>
        </section>
      )}
      {unattached.map((group) => <MapCard key={group.node.id} group={group} wide {...cardProps} />)}
      {!gateways.length && !meshNodes.length && !unattached.length && (
        <p className="rounded-xl border border-border/60 px-4 py-3 text-sm text-muted-foreground">
          {inventoryLoading ? "Loading network map…" : "No devices were reported for this network."}
        </p>
      )}
    </section>
  );
}

import { ChevronDown, ChevronRight } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import type { NetworkTopologySnapshot, TopologyNode } from "../../../../core/networkTopology";
import { topologyCaption, topologyIcon } from "./nodePresentation";

type PreviewSource = "pointer" | "focus";

export type NetworkTreeProps = {
  snapshot: NetworkTopologySnapshot;
  includedIds: ReadonlySet<string> | null;
  collapsedIds: ReadonlySet<string>;
  selectedId: string | null;
  onToggle: (id: string) => void;
  onInspect: (id: string, anchor: HTMLElement) => void;
  onPreview: (id: string, anchor: HTMLElement, source: PreviewSource) => void;
  onPreviewLeave: (id: string, source: PreviewSource) => void;
};

type Row = {
  node: TopologyNode;
  level: number;
  position: number;
  siblingCount: number;
  expanded: boolean | undefined;
};

function visibleRows({ rootId, nodes }: NetworkTopologySnapshot, includedIds: NetworkTreeProps["includedIds"], collapsedIds: ReadonlySet<string>) {
  const rows: Row[] = [];
  const included = (id: string) => nodes.has(id) && (!includedIds || includedIds.has(id));
  function visit(ids: readonly string[], level: number) {
    ids.forEach((id, index) => {
      const node = nodes.get(id)!;
      const children = node.children.filter(included);
      const expanded = children.length ? includedIds !== null || !collapsedIds.has(id) : undefined;
      rows.push({ node, level, position: index + 1, siblingCount: ids.length, expanded });
      if (expanded) visit(children, level + 1);
    });
  }
  if (included(rootId)) visit([rootId], 1);
  return rows;
}

export function NetworkTree({
  snapshot, includedIds, collapsedIds, selectedId, onToggle, onInspect, onPreview, onPreviewLeave,
}: NetworkTreeProps) {
  const rows = useMemo(() => visibleRows(snapshot, includedIds, collapsedIds), [snapshot, includedIds, collapsedIds]);
  const visibleIds = useMemo(() => new Set(rows.map(({ node }) => node.id)), [rows]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const lastFocusedElement = useRef<HTMLDivElement | null>(null);
  const previousNodes = useRef(snapshot.nodes);
  const search = useRef({ value: "", timestamp: 0 });

  let activeId = focusId;
  while (activeId !== null && !visibleIds.has(activeId)) {
    activeId = (snapshot.nodes.get(activeId) ?? previousNodes.current.get(activeId))?.parentId ?? null;
  }
  if (activeId === null) activeId = selectedId && visibleIds.has(selectedId) ? selectedId : rows[0]?.node.id ?? null;

  useLayoutEffect(() => {
    const previous = lastFocusedElement.current;
    if (previous && !previous.isConnected && document.activeElement === document.body) {
      const next = activeId ? elements.current.get(activeId) : undefined;
      if (next) next.focus();
      else lastFocusedElement.current = null;
    }
    if (focusId !== null && focusId !== activeId) setFocusId(activeId);
    previousNodes.current = snapshot.nodes;
  }, [activeId, focusId, snapshot.nodes]);

  function activate(row: Row, anchor: HTMLElement) {
    if (row.node.kind === "group") {
      if (row.expanded !== undefined && !includedIds) onToggle(row.node.id);
      return;
    }
    onInspect(row.node.id, anchor);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>, row: Row, index: number) {
    const { node, expanded } = row;
    let destination: string | null | undefined;
    switch (event.key) {
      case "ArrowDown":
        destination = rows[index + 1]?.node.id;
        break;
      case "ArrowUp":
        destination = rows[index - 1]?.node.id;
        break;
      case "ArrowRight":
        if (expanded) destination = rows[index + 1]?.node.id;
        if (expanded === false) onToggle(node.id);
        break;
      case "ArrowLeft":
        if (expanded && !includedIds) onToggle(node.id);
        else destination = node.parentId;
        break;
      case "Home":
        destination = rows[0]?.node.id;
        break;
      case "End":
        destination = rows.at(-1)?.node.id;
        break;
      case "Enter":
        activate(row, event.currentTarget);
        break;
      case " ":
        if (expanded !== undefined && !includedIds) onToggle(node.id);
        else activate(row, event.currentTarget);
        break;
      default: {
        if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
        const character = event.key.toLocaleLowerCase();
        const now = Date.now();
        const previous = now - search.current.timestamp < 650 ? search.current.value : "";
        const prefix = previous && previous !== character ? previous + character : character;
        search.current = { value: prefix, timestamp: now };
        const ordered = [...rows.slice(index + 1), ...rows.slice(0, index + 1)];
        destination = ordered.find(({ node: candidate }) => candidate.label.toLocaleLowerCase().startsWith(prefix))?.node.id;
      }
    }
    event.preventDefault();
    if (destination) elements.current.get(destination)?.focus();
  }

  return (
    <div role="tree" aria-label="Network topology" className="@container overflow-x-auto rounded-xl border border-border/60 bg-card/40">
      {rows.map((row, index) => {
        const { node, expanded, level, position, siblingCount } = row;
        const Icon = topologyIcon(node);
        const caption = topologyCaption(node);
        const Chevron = expanded ? ChevronDown : ChevronRight;
        return (
          <div
            key={node.id}
            ref={(element) => {
              if (element) elements.current.set(node.id, element);
              else elements.current.delete(node.id);
            }}
            role="treeitem"
            aria-level={level}
            aria-posinset={position}
            aria-setsize={siblingCount}
            aria-expanded={expanded}
            aria-selected={node.kind === "group" ? undefined : selectedId === node.id}
            data-topology-node={node.id}
            tabIndex={node.id === activeId ? 0 : -1}
            onKeyDown={(event) => handleKey(event, row, index)}
            onFocus={(event) => {
              lastFocusedElement.current = event.currentTarget;
              setFocusId(node.id);
              onPreview(node.id, event.currentTarget, "focus");
            }}
            onBlur={(event) => {
              if (event.currentTarget.isConnected) lastFocusedElement.current = null;
              onPreviewLeave(node.id, "focus");
            }}
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch") onPreview(node.id, event.currentTarget, "pointer");
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== "touch") onPreviewLeave(node.id, "pointer");
            }}
            onClick={(event) => {
              event.currentTarget.focus();
              if (event.target instanceof Element && event.target.closest("[data-disclosure]")) {
                onToggle(node.id);
              } else {
                activate(row, event.currentTarget);
              }
            }}
            className={cn(
              "flex min-h-11 cursor-pointer items-center gap-1 border-b border-border/50 py-1.5 pe-1 last:border-0 @md:gap-2 @md:pe-3",
              "hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              selectedId === node.id && "bg-muted",
            )}
            style={{ paddingInlineStart: `calc(6px + min(${16 * Math.min(level - 1, 12)}px, ${2 * Math.min(level - 1, 12)}cqi))` }}
          >
            <span
              aria-hidden="true"
              data-disclosure={expanded !== undefined && !includedIds ? "" : undefined}
              className={cn(
                "grid min-h-8 w-5 shrink-0 place-items-center rounded-md text-muted-foreground @md:w-8",
                expanded !== undefined && !includedIds && "hover:bg-muted",
              )}
            >
              {expanded !== undefined && <Chevron className="size-[16px] @md:size-4" />}
            </span>
            <Icon aria-hidden="true" className="size-[16px] shrink-0 text-muted-foreground @md:size-4" />
            <span className="min-w-0 flex-1 wrap-anywhere @md:flex @md:flex-wrap @md:items-baseline @md:gap-x-2">
              <span className="block text-sm font-medium">{node.label}</span>
              {caption && <span className="block text-xs text-muted-foreground">{caption}</span>}
            </span>
          </div>
        );
      })}
    </div>
  );
}

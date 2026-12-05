import type { MouseEvent } from "react";

import { Card } from "~/components/ui/card";
import { cn } from "~/lib/utils";

import type { SurveyRun } from "../../../../core/rf/survey";

type Position = { x: number; y: number };

type SurveyMapProps = {
  image: { url: string; width: number; height: number };
  points: SurveyRun["points"];
  placements: SurveyRun["placements"];
  nodeNames: Readonly<Record<string, string>>;
  onMark?: (position: Position) => void;
};

const pointSymbol = "size-2.5 rounded-full border border-background bg-foreground";
const nodeSymbol = "size-3 rotate-45 border border-foreground bg-background";

function Marker({ position, label, kind }: { position: Position; label: string; kind: "point" | "node" }) {
  const labelAbove = position.y > 0.85 || (position.y >= 0.15 && kind === "node");
  const labelInset = kind === "node" && (position.y < 0.15 || position.y > 0.85) ? "1.25rem" : "0.125rem";
  return (
    <span className="absolute" style={{ left: `${position.x * 100}%`, top: `${position.y * 100}%` }}>
      <span
        aria-hidden="true"
        className={cn("absolute -translate-x-1/2 -translate-y-1/2 shadow-sm", kind === "point" ? pointSymbol : nodeSymbol)}
      />
      <span
        className={cn(
          "absolute w-max max-w-32 truncate rounded-sm bg-background px-1 text-2xs text-foreground shadow-sm",
          position.x >= 0.5 ? "right-2" : "left-2",
        )}
        style={labelAbove ? { bottom: labelInset } : { top: labelInset }}
        title={label}
      >
        <span className="sr-only">{kind === "point" ? "Measurement point: " : "Node placement: "}</span>
        {label}
      </span>
    </span>
  );
}

export function SurveyMap({ image, points, placements, nodeNames, onMark }: SurveyMapProps) {
  function mark(event: MouseEvent<HTMLImageElement>) {
    if (!onMark) return;
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    if (!width || !height) return;
    onMark({
      x: Math.max(0, Math.min(1, (event.clientX - left) / width)),
      y: Math.max(0, Math.min(1, (event.clientY - top) / height)),
    });
  }

  return (
    <figure className="min-w-0 space-y-2">
      <Card>
        <div className="relative">
          <img
            alt="Imported floor plan"
            className={cn("block h-auto w-full select-none", onMark && "cursor-crosshair")}
            draggable={false}
            height={image.height}
            onClick={onMark ? mark : undefined}
            src={image.url}
            width={image.width}
          />
          <div className="pointer-events-none absolute inset-0">
            {placements.map((placement) => (
              <Marker key={placement.nodeId} position={placement} label={nodeNames[placement.nodeId] ?? "Mesh node"} kind="node" />
            ))}
            {points.map((point) => <Marker key={point.id} position={point} label={point.label} kind="point" />)}
          </div>
        </div>
      </Card>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className={pointSymbol} />Measurement point</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className={nodeSymbol} />Node placement</span>
      </figcaption>
    </figure>
  );
}

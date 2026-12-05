import { Card } from "~/components/ui/card";

import { surveyUnits, type SurveyComparison, type SurveyMetric, type SurveyRun } from "../../../../core/rf/survey";

type SurveyResultProps = {
  comparison: SurveyComparison;
  points: SurveyRun["points"];
  nodeNames: Readonly<Record<string, string>>;
};

const reasonText: Record<Extract<SurveyComparison, { comparable: false }>["reason"], string> = {
  "same-run": "Choose two different survey runs.",
  "different-plan": "The runs must use the same network and floor plan.",
  "different-protocol": "Use the same collection method, provenance, instrument and procedure in both runs.",
  "overlapping-captures": "The before run must end before the after run begins.",
  "no-common-measurements": "The runs need a shared metric at a measurement point with the same ID and position.",
};

const metricLabels: Record<SurveyMetric, string> = {
  signalDbm: "Signal",
  downloadMbps: "Download",
  uploadMbps: "Upload",
  latencyMs: "Latency",
};
const metricKeys = Object.keys(metricLabels) as SurveyMetric[];
const valueFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });
const deltaFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6, signDisplay: "exceptZero" });
const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });

function placementLabel(position: { x: number; y: number } | null) {
  return position ? `X ${percentFormat.format(position.x)}, Y ${percentFormat.format(position.y)}` : "Unplaced";
}

export function SurveyResult({ comparison, points, nodeNames }: SurveyResultProps) {
  if (!comparison.comparable) {
    return <p role="status" className="text-sm text-muted-foreground">{reasonText[comparison.reason]}</p>;
  }

  const pointNames = new Map(points.map(({ id, label }) => [id, label]));
  return (
    <div className="min-w-0 space-y-4">
      <p className="text-xs text-muted-foreground">Median values at matched points. Change is after minus before.</p>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px] tabular-nums">
            <caption className="sr-only">Paired measurements by floor plan point</caption>
            <thead className="border-b text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-normal">Point</th>
                <th scope="col" className="px-3 py-2 font-normal">Metric</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Before</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">After</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Change</th>
              </tr>
            </thead>
            <tbody>
              {comparison.points.flatMap(({ pointId, measurements }) => metricKeys.map((metric) => {
                const measurement = measurements[metric];
                if (!measurement) return null;
                const { before, beforeCount, after, afterCount, delta } = measurement;
                const unit = surveyUnits[metric];
                return (
                  <tr key={`${pointId}:${metric}`} className="border-b border-border/50 last:border-b-0">
                    <th scope="row" className="px-3 py-2 font-medium break-words">{pointNames.get(pointId) ?? pointId}</th>
                    <td className="px-3 py-2">{metricLabels[metric]}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      {valueFormat.format(before)} {unit}
                      <div className="text-xs text-muted-foreground">{beforeCount} {beforeCount === 1 ? "sample" : "samples"}</div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      {valueFormat.format(after)} {unit}
                      <div className="text-xs text-muted-foreground">{afterCount} {afterCount === 1 ? "sample" : "samples"}</div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">{deltaFormat.format(delta)} {unit}</td>
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
      </Card>
      <div className="space-y-2">
        <h3 className="text-sm font-medium">Placement changes</h3>
        {comparison.placementChanges.length === 0 ? (
          <p className="text-xs text-muted-foreground">No placements changed between runs.</p>
        ) : (
          <Card>
            <ul className="divide-y divide-border/50">
              {comparison.placementChanges.map(({ nodeId, before, after }) => (
                <li key={nodeId} className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-3 py-2 text-xs">
                  <span className="min-w-0 break-words font-medium">{nodeNames[nodeId] ?? "Mesh node"}</span>
                  <span className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
                    <span>Before {placementLabel(before)}</span>
                    <span>After {placementLabel(after)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </div>
  );
}

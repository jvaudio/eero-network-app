import { useEffect, useId, useState, type FormEvent } from "react";
import { bridge, useCommand, useQuery } from "~/app/useCommand";
import { Button } from "~/components/ui/button";
import { Card, Section } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { datedName, saveTextFile } from "~/lib/saveFile";
import type { Eero, Network } from "../../../../core/model";
import type { FloorPlanImage } from "../../../../core/rf/floorPlan";
import {
  surveyUnits, type compareSurveys, type exportSurveyComparison, type SurveyCapture, type SurveyMetric, type SurveyRun,
} from "../../../../core/rf/survey";
import { SurveyMap } from "./SurveyMap";
import { SurveyResult } from "./SurveyResult";

type Position = { x: number; y: number };
type Plan = FloorPlanImage & { url: string };
type Comparison = { comparison: ReturnType<typeof compareSurveys>; report: ReturnType<typeof exportSurveyComparison> };
const MAX_PNG = 8 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const selectClass = "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-ring";
const metricFields: { id: SurveyMetric; label: string; min: number; max?: number }[] = [
  { id: "signalDbm", label: "Signal", min: -127, max: 0 },
  { id: "downloadMbps", label: "Download", min: 0 },
  { id: "uploadMbps", label: "Upload", min: 0 },
  { id: "latencyMs", label: "Latency", min: 0 },
];

function floorPlanData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn't read the floor plan."));
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result.slice(reader.result.indexOf(",") + 1)) : reject(new Error("Couldn't read the floor plan."));
    reader.readAsDataURL(file);
  });
}

export function surveyNodeKey(networkId: string, eeroId: string): string {
  return `${encodeURIComponent(networkId)}/eero/${encodeURIComponent(eeroId)}`;
}

export function SurveyWorkspace() {
  const [open, setOpen] = useState(false);
  const [started, setStarted] = useState(false);
  return (
    <Section title="Floor-plan surveys" tools={<Button variant="outline" aria-expanded={open} onClick={() => { setStarted(true); setOpen(!open); }}>{open ? "Hide survey" : "Open survey"}</Button>}>
      {started && <div hidden={!open}><NetworkSurvey /></div>}
    </Section>
  );
}

function NetworkSurvey() {
  const network = useQuery<Network>("network.get");
  const [selected, setSelected] = useState<string | undefined>();
  useEffect(() => bridge().on?.((event) => {
    if (event.type === "network.selected") setSelected(event.networkId);
  }), []);
  const id = network.data?.id;
  if (!id || (selected && selected !== id)) return <p className="text-sm text-muted-foreground">{network.error?.message ?? "Loading the selected network…"}</p>;
  return <SurveyEditor key={id} networkId={id} />;
}

function SurveyEditor({ networkId }: { networkId: string }) {
  const nodes = useQuery<Eero[]>("eero.list", { networkId });
  const inspect = useCommand<{ base64: string }, FloorPlanImage>("survey.plan.inspect");
  const importCapture = useCommand<{ json: string; points: SurveyRun["points"] }, SurveyCapture>("survey.capture.import");
  const validate = useCommand<{ run: SurveyRun }, SurveyRun>("survey.run.validate");
  const compare = useCommand<{ before: SurveyRun; after: SurveyRun }, Comparison>("survey.compare");
  const [plan, setPlan] = useState<Plan>();
  const [points, setPoints] = useState<SurveyRun["points"]>([]);
  const [placements, setPlacements] = useState<SurveyRun["placements"]>([]);
  const [before, setBefore] = useState<SurveyRun>();
  const [result, setResult] = useState<Comparison>();
  const [showBefore, setShowBefore] = useState(false);
  const [capture, setCapture] = useState<SurveyCapture>();
  const [samples, setSamples] = useState<SurveyCapture["samples"]>([]);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [markMode, setMarkMode] = useState<"point" | "node">("point");
  const [pointName, setPointName] = useState("");
  const [nodeId, setNodeId] = useState("");
  const nodeNames = Object.fromEntries((nodes.data ?? []).map((eero) => [surveyNodeKey(networkId, eero.id), eero.location]));
  const ids = useId();
  const locked = busy || Boolean(result);
  const pass = before ? "After" : "Before";

  async function loadPlan(file: File) {
    setError(undefined);
    setMessage(undefined);
    setBusy(true);
    try {
      if (file.size > MAX_PNG) throw new Error("Floor plan exceeds 8 MiB.");
      const base64 = await floorPlanData(file);
      const checked = await inspect.run({ base64 });
      if (!checked.ok) throw new Error(checked.error.message);
      const bitmap = await createImageBitmap(new Blob([await file.arrayBuffer()], { type: "image/png" }));
      const matches = bitmap.width === checked.result.width && bitmap.height === checked.result.height;
      bitmap.close();
      if (!matches) throw new Error("The decoded floor plan dimensions did not match the PNG header.");
      setPlan({ ...checked.result, url: `data:image/png;base64,${base64}` });
      setMessage("Floor plan loaded.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't open the floor plan.");
    } finally {
      setBusy(false);
    }
  }

  function mark({ x, y }: Position) {
    if (locked || !plan) return;
    setError(undefined);
    setMessage(undefined);
    if (markMode === "node") {
      if (!Object.hasOwn(nodeNames, nodeId)) { setError("Choose a mesh node to place."); return; }
      setPlacements((previous) => [...previous.filter((p) => p.nodeId !== nodeId), { nodeId, x, y }]);
      setMessage(`${nodeNames[nodeId]} placed.`);
      return;
    }
    const label = pointName.trim();
    if (!label) { setError("Enter a point name."); return; }
    const slug = label.normalize("NFKD").replace(/\p{Mark}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|[-]+$/g, "").slice(0, 48);
    const id = points.find((point) => point.label === label)?.id ?? (slug || `point-${crypto.randomUUID()}`);
    const existing = points.find((point) => point.id === id);
    if (existing && existing.label !== label) { setError("Choose a name with a different capture ID."); return; }
    if (existing && (samples.some((sample) => sample.pointId === id) || capture?.samples.some((sample) => sample.pointId === id))) {
      setError("This point already has readings for this pass.");
      return;
    }
    setPoints((previous) => existing
      ? previous.map((p) => p.id === id ? { id, label, x, y } : p)
      : [...previous, { id, label, x, y }]);
    setMessage(`${label} marked. Capture ID ${id}.`);
  }

  function markWithCoordinates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    mark({ x: Number(values.get("x")) / 100, y: Number(values.get("y")) / 100 });
  }

  function addReading(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const pointId = String(fields.get("point"));
    const readings = Object.fromEntries(metricFields.flatMap(({ id }) => {
      const value = fields.get(id);
      return typeof value === "string" && value !== "" ? [[id, Number(value)]] : [];
    }));
    setError(undefined);
    if (!Object.keys(readings).length) { setError("Enter at least one measurement."); return; }
    setSamples((previous) => [...previous, { pointId, at: new Date().toISOString(), ...readings }]);
    setMessage(`Reading added for ${points.find((point) => point.id === pointId)?.label ?? pointId}.`);
    for (const { id } of metricFields) {
      const input = event.currentTarget.elements.namedItem(id);
      if (input instanceof HTMLInputElement) input.value = "";
    }
  }

  async function loadCapture(file: File) {
    setError(undefined);
    setMessage(undefined);
    setBusy(true);
    try {
      if (file.size > MAX_JSON) throw new Error("The phone survey file exceeds 1 MiB.");
      const imported = await importCapture.run({ json: await file.text(), points });
      if (!imported.ok) throw new Error(imported.error.message);
      setCapture(imported.result);
      setMessage(`${imported.result.samples.length} phone readings imported.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't import the capture.");
    } finally {
      setBusy(false);
    }
  }

  async function savePass(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!plan) return;
    const form = new FormData(event.currentTarget);
    const run: SurveyRun = {
      id: before ? "after" : "before",
      networkId,
      floorPlanDigest: plan.digest,
      label: pass,
      points,
      placements,
      capture: capture ?? {
        version: 1,
        method: "manual",
        provenance: "operator-entered",
        instrument: String(form.get("instrument") ?? ""),
        procedure: String(form.get("procedure") ?? ""),
        units: surveyUnits,
        samples,
      },
    };
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const saved = await validate.run({ run });
      if (!saved.ok) { setError(saved.error.message); return; }
      if (!before) {
        setBefore(saved.result);
        setSamples([]);
        setCapture(undefined);
        setMessage("Before survey saved. Move the node on the plan and collect the after readings.");
        return;
      }
      const compared = await compare.run({ before, after: saved.result });
      if (!compared.ok) { setError(compared.error.message); return; }
      setResult(compared.result);
      setShowBefore(false);
      setMessage(compared.result.comparison.comparable ? "Comparison ready." : "These surveys aren't comparable.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">Keep the survey open until you export the comparison. The floor plan stays on this computer.</p>
      {!plan ? (
        <Card padded>
          <label className="grid gap-2 text-sm font-medium">
            Import PNG floor plan
            <Input type="file" accept="image/png,.png" disabled={busy} onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void loadPlan(file);
            }} />
          </label>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">{result ? "Survey comparison" : `${pass} survey`}</h3>
            {result && (
              <div className="flex flex-wrap gap-2" role="group" aria-label="Floor plan annotations">
                <Button variant="outline" size="sm" aria-pressed={showBefore} onClick={() => setShowBefore(true)}>Before placements</Button>
                <Button variant="outline" size="sm" aria-pressed={!showBefore} onClick={() => setShowBefore(false)}>After placements</Button>
              </div>
            )}
          </div>
          <SurveyMap image={plan} points={result && showBefore && before ? before.points : points} placements={result && showBefore && before ? before.placements : placements} nodeNames={nodeNames} onMark={locked ? undefined : mark} />
          <div hidden={Boolean(result)} className="space-y-4">
          <Card padded className="space-y-3">
            <form className="grid gap-3 sm:grid-cols-2" onSubmit={markWithCoordinates}>
              <label className="grid gap-1 text-xs">
                Mark on the floor plan
                <select className={selectClass} disabled={locked} value={markMode} onChange={(event) => setMarkMode(event.target.value === "node" ? "node" : "point")}>
                  <option value="point">Measurement point</option>
                  <option value="node">Mesh node</option>
                </select>
              </label>
              {markMode === "point" ? (
                <label className="grid gap-1 text-xs">Point name<Input value={pointName} maxLength={120} disabled={locked} onChange={(event) => setPointName(event.target.value)} /></label>
              ) : (
                <label className="grid gap-1 text-xs">Mesh node
                  <select className={selectClass} disabled={locked} value={nodeId} onChange={(event) => setNodeId(event.target.value)}>
                    <option value="">Choose a node</option>
                    {Object.entries(nodeNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </label>
              )}
              <label className="grid gap-1 text-xs">From left (%)<Input name="x" type="number" min="0" max="100" step="any" required disabled={locked} /></label>
              <label className="grid gap-1 text-xs">From top (%)<Input name="y" type="number" min="0" max="100" step="any" required disabled={locked} /></label>
              <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                <Button type="submit" variant="outline" size="sm" disabled={locked}>Place at coordinates</Button>
                <span className="text-xs text-muted-foreground">Or click the floor plan.</span>
              </div>
            </form>
            {points.length > 0 && <p className="wrap-anywhere text-xs text-muted-foreground">Capture IDs {points.map((point) => point.id).join(", ")}</p>}
          </Card>
          {points.length > 0 && placements.length > 0 && (
            <Card padded className="space-y-4">
              {!capture && (
                <form className="grid gap-3 sm:grid-cols-2" onSubmit={addReading}>
                  <label className="grid gap-1 text-xs sm:col-span-2">
                    Measurement point
                    <select name="point" className={selectClass} disabled={locked} required>
                      {points.map((point) => <option key={point.id} value={point.id}>{point.label}</option>)}
                    </select>
                  </label>
                  {metricFields.map(({ id, label, min, max }) => (
                    <label key={id} className="grid gap-1 text-xs">
                      {label} ({surveyUnits[id]})
                      <Input name={id} type="number" step="any" min={min} max={max} disabled={locked} />
                    </label>
                  ))}
                  <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                    <Button type="submit" variant="outline" size="sm" disabled={locked}>Add manual reading</Button>
                    <span className="text-xs text-muted-foreground">{samples.length} {samples.length === 1 ? "reading" : "readings"}</span>
                  </div>
                </form>
              )}
              {samples.length === 0 && !capture && (
                <label className="grid gap-1 text-xs">
                  Import phone capture JSON
                  <Input type="file" accept="application/json,.json" disabled={locked} onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void loadCapture(file);
                  }} />
                </label>
              )}
              {capture && <p className="text-xs">{capture.samples.length} phone readings · {capture.provenance}</p>}
              <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => void savePass(event)}>
                {!capture && (
                  <>
                    <label className="grid gap-1 text-xs" htmlFor={ids + "-instrument"}>Instrument<Input id={ids + "-instrument"} name="instrument" required maxLength={120} disabled={locked} /></label>
                    <label className="grid gap-1 text-xs" htmlFor={ids + "-procedure"}>Collection procedure<Input id={ids + "-procedure"} name="procedure" required maxLength={500} disabled={locked} /></label>
                  </>
                )}
                <div className="flex flex-wrap gap-2 sm:col-span-2">
                  <Button type="submit" size="sm" disabled={locked || (!samples.length && !capture)}>{before ? "Compare surveys" : "Save before survey"}</Button>
                  {(capture || samples.length > 0) && !locked && (
                    <Button variant="ghost" type="button" size="sm" onClick={() => { setCapture(undefined); setSamples([]); setMessage(undefined); setError(undefined); }}>Clear current readings</Button>
                  )}
                </div>
              </form>
            </Card>
          )}
          </div>
          {result && (
            <>
              <SurveyResult comparison={result.comparison} points={before?.points ?? points} nodeNames={nodeNames} />
              <div className="flex gap-2">
                {result.report.comparable && <Button variant="outline" onClick={() => void saveTextFile(datedName("coverage-comparison", "json"), JSON.stringify(result.report, null, 2) + "\n")}>Export comparison</Button>}
                <Button variant="ghost" onClick={() => { setResult(undefined); setMessage(undefined); }}>Edit after survey</Button>
              </div>
            </>
          )}
        </>
      )}
      {busy && <p role="status" className="text-xs text-muted-foreground">Working…</p>}
      {message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
      {error && <p role="alert" className="text-sm text-destructive-foreground">{error}</p>}
    </div>
  );
}

import { BackendError } from "../../errors";
import type { RadioHistoryFeed } from "../../plus";
import { bandOf } from "./eero";

type RawRadioHistory = {
  eeros?: { eero_id?: unknown; location?: unknown }[];
  utilization?: {
    eero_id?: unknown;
    band?: unknown;
    channel?: unknown;
    time_series_data?: { timestamp?: unknown; busy?: unknown }[];
  }[];
};

const idText = (id: unknown) => (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
  (typeof id === "string" && /^\d+$/.test(id)) ? String(id) : null;

export function mapRadioHistory(raw: RawRadioHistory | null): RadioHistoryFeed[] {
  if (!Array.isArray(raw?.utilization)) throw new BackendError("eero_error", "eero did not return a radio history series.");
  const names = new Map<string, string>();
  for (const node of Array.isArray(raw?.eeros) ? raw.eeros : []) {
    const id = idText(node?.eero_id);
    if (id && typeof node?.location === "string" && node.location.trim()) names.set(id, node.location.trim());
  }
  const rows: RadioHistoryFeed[] = [];
  for (const row of raw.utilization) {
    if (!row || typeof row.band !== "string" || !Array.isArray(row.time_series_data)) continue;
    const eeroId = idText(row.eero_id);
    const band = bandOf(row.band);
    if (!eeroId || !band) continue;
    const radio = band === "5" && /_low$/i.test(row.band) ? "low" : band === "5" && /_high$/i.test(row.band) ? "high" : null;
    const channel = typeof row.channel === "number" && Number.isSafeInteger(row.channel) && row.channel > 0 ? row.channel : null;
    const samples: RadioHistoryFeed["samples"] = [];
    for (const point of row.time_series_data) {
      const at = point?.timestamp;
      const busy = point?.busy;
      if (typeof at === "number" && Number.isSafeInteger(at) && typeof busy === "number" && Number.isFinite(busy) && busy >= 0 && busy <= 100) {
        samples.push({ at, busy });
      }
    }
    if (samples.length) rows.push({ eeroId, band, radio, channel, location: names.get(eeroId) ?? null, samples });
  }
  return rows;
}

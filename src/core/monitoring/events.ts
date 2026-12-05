import type { MonitoringObservation, MonitoringSource } from "./types";

type Period = { from: number; to: number };
type PresenceState = "online" | "offline" | "unobserved";

export type PresenceSpan = Period & {
  state: PresenceState;
  eeroId: string | null;
  source: MonitoringSource | null;
};

export type PresenceAlert = {
  id: string;
  at: number;
  state: Exclude<PresenceState, "unobserved">;
  deviceId: string;
};

export type OutageInterval = Period & {
  durationMs: number;
  state: "gateway" | "wan" | "cloud" | "healthy" | "unobserved" | "provider-outage";
  attribution: "inferred" | "reported" | "unobserved";
  source: MonitoringSource | null;
  reason: string | null;
};

export function desktopProbeLabels(rows: Array<{ from: number; source: { kind: string; viewpoint?: string | null } | null }>) {
  const labels = new Map<string, string>();
  for (const { source } of rows.toSorted((a, b) => a.from - b.from)) {
    if (source?.kind === "host" && source.viewpoint && !labels.has(source.viewpoint)) {
      labels.set(source.viewpoint, `Probe ${labels.size + 1}`);
    }
  }
  return labels;
}

function sourceKey(source: MonitoringSource | null): string {
  return JSON.stringify([source?.kind, source?.viewpoint]);
}

function ordered(observations: MonitoringObservation[], now: number): MonitoringObservation[] {
  const seen = new Set<string>();
  return observations
    .filter((entry) => entry.observedAt <= now && entry.collectedAt <= now)
    .sort((a, b) => a.observedAt - b.observedAt || b.collectedAt - a.collectedAt || a.id.localeCompare(b.id))
    .filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
}

function gapsFor(observations: MonitoringObservation[], feed: string, source?: MonitoringSource, deviceId?: string): Period[] {
  return observations.flatMap((entry) => {
    const { from, to, feed: scope } = entry.data;
    if (entry.kind !== "gap" || (scope != null && scope !== feed)) return [];
    if (typeof entry.data.deviceId === "string" && entry.data.deviceId !== deviceId) return [];
    if (scope == null && entry.source.kind === "host" && feed !== "reachability") return [];
    if (entry.source.viewpoint && source?.viewpoint && entry.source.viewpoint !== source.viewpoint) return [];
    if (typeof from !== "number" || typeof to !== "number" || to <= from) return [];
    return [{ from, to }];
  }).sort((a, b) => a.from - b.from);
}

function expiresAt(entry: MonitoringObservation): number {
  switch (entry.freshness.state) {
    case "current":
    case "stale":
      return entry.freshness.expiresAt;
    default:
      return entry.observedAt;
  }
}

function coverage(samples: MonitoringObservation[], gaps: Period[], now: number) {
  let gapIndex = 0;
  return samples.flatMap((entry, index) => {
    const from = entry.observedAt;
    while ((gaps[gapIndex]?.to ?? Infinity) <= from) gapIndex++;
    if ((gaps[gapIndex]?.from ?? Infinity) <= from) return [];
    if (from === samples[index - 1]?.observedAt) return [];
    const until = Math.min(expiresAt(entry), gaps[gapIndex]?.from ?? Infinity);
    const nextAt = samples[index + 1]?.observedAt ?? Infinity;
    return [{ entry, from, until, to: Math.max(from, Math.min(until, nextAt, now)) }];
  });
}

function append<T extends Period>(spans: T[], span: T, equal: (a: T, b: T) => boolean) {
  if (span.to <= span.from) return;
  const last = spans.at(-1);
  if (last && last.to === span.from && equal(last, span)) {
    last.to = span.to;
    if ("durationMs" in last) last.durationMs = last.to - last.from;
  } else {
    spans.push(span);
  }
}

export function presenceHistory(
  observations: MonitoringObservation[],
  deviceId: string,
  now: number,
  debounceMs = 60_000,
): { spans: PresenceSpan[]; alerts: PresenceAlert[] } {
  const timeline = ordered(observations, now);
  const samples = timeline.filter(({ kind, data }) =>
    kind === "presence" && data.deviceId === deviceId && typeof data.connected === "boolean");
  const gaps = gapsFor(timeline, "presence", undefined, deviceId);
  const spans: PresenceSpan[] = [];
  const alerts: PresenceAlert[] = [];
  let stable: PresenceSpan["state"] = "unobserved";
  let candidate: { state: PresenceState; from: number } | undefined;
  let previousEnd = Math.min(samples[0]?.observedAt ?? now, gaps[0]?.from ?? now);
  let previousSource: MonitoringSource | null = null;

  const add = (span: PresenceSpan) => append(spans, span, (a, b) =>
    a.state === b.state && a.eeroId === b.eeroId && sourceKey(a.source) === sourceKey(b.source));

  for (const { entry, from, to, until } of coverage(samples, gaps, now)) {
    if (from > previousEnd) {
      add({ from: previousEnd, to: from, state: "unobserved", eeroId: null, source: null });
    }
    if (from > previousEnd || sourceKey(entry.source) !== sourceKey(previousSource) || until <= from) {
      stable = "unobserved";
      candidate = undefined;
    }
    if (until <= from) continue;

    const state = entry.data.connected ? "online" : "offline";
    if (stable === "unobserved" || state === stable) {
      stable = state;
      candidate = undefined;
    } else {
      if (candidate?.state !== state) candidate = { state, from };
      if (from - candidate.from >= debounceMs) {
        stable = state;
        alerts.push({ id: JSON.stringify([deviceId, state, candidate.from]), at: from, state, deviceId });
        candidate = undefined;
      }
    }

    add({
      from,
      to,
      state,
      eeroId: state === "online" && typeof entry.data.eeroId === "string"
        ? entry.data.eeroId
        : null,
      source: entry.source,
    });
    previousEnd = to;
    previousSource = entry.source;
  }
  add({ from: previousEnd, to: now, state: "unobserved", eeroId: null, source: null });
  return { spans, alerts };
}

function inferredState(entry: MonitoringObservation): OutageInterval["state"] {
  const { gateway, wan, cloud } = entry.data;
  if (gateway === "down") return "gateway";
  if (gateway !== "up") return "unobserved";
  if (wan === "down") return "wan";
  if (wan !== "up") return "unobserved";
  if (cloud === "down") return "cloud";
  return cloud === "up" ? "healthy" : "unobserved";
}

export function outageHistory(
  observations: MonitoringObservation[],
  now: number,
): { intervals: OutageInterval[]; current: OutageInterval[] } {
  const timeline = ordered(observations, now);
  const streams = new Map<string, MonitoringObservation[]>();
  const intervals: OutageInterval[] = [];
  const current: OutageInterval[] = [];

  for (const entry of timeline) {
    const { kind, source, data } = entry;
    if (kind === "reachability") {
      if (!source.viewpoint || !["host", "demo", "fake"].includes(source.kind)) continue;
    } else if (kind === "provider-outage") {
      if (!["eero-cloud", "demo", "fake"].includes(source.kind)) continue;
      if (data.state !== "active" && data.state !== "resolved") continue;
    } else {
      continue;
    }
    const key = JSON.stringify([kind, sourceKey(source)]);
    const stream = streams.get(key) ?? [];
    stream.push(entry);
    streams.set(key, stream);
  }

  let hasReachability = false;
  for (const stream of streams.values()) {
    const [first] = stream;
    if (!first) continue;
    const { kind, source } = first;
    const reported = kind === "provider-outage";
    hasReachability ||= !reported;
    const gaps = gapsFor(timeline, kind, source);
    const spans: OutageInterval[] = [];
    const add = (from: number, to: number, state: OutageInterval["state"], reason: string | null) => {
      const attribution = state === "unobserved" ? "unobserved" : reported ? "reported" : "inferred";
      const span = { from, to, durationMs: to - from, state, attribution, source, reason } as const;
      append(spans, span, (a, b) => a.state === b.state && a.reason === b.reason);
      const last = spans.at(-1);
      return last?.to === to && last.state === state && last.reason === reason ? last : span;
    };
    let lastEnd = reported ? -Infinity : Math.min(first.observedAt, gaps[0]?.from ?? now);
    let latest: OutageInterval | undefined;
    let staleAt = Infinity;
    for (const { entry, from, to, until } of coverage(stream, gaps, now)) {
      const { data } = entry;
      const reason = typeof data.reason === "string" ? data.reason : null;
      if (reported) {
        const start = typeof data.from === "number" ? Math.min(data.from, from) : from;
        const end = typeof data.to === "number" ? Math.min(data.to, now) : to;
        if (data.state === "active" || (typeof data.from === "number" && typeof data.to === "number")) {
          const report = add(Math.max(start, lastEnd), end, "provider-outage", reason);
          if (report.durationMs > 0) lastEnd = end;
          latest = data.state === "active" && until > now && (typeof data.to !== "number" || data.to > now)
            ? spans.at(-1) ?? report
            : undefined;
        } else {
          latest = undefined;
        }
        continue;
      }
      if (from > lastEnd) add(lastEnd, from, "unobserved", "coverage-gap");
      const state = inferredState(entry);
      const interval = add(from, to, state, reason);
      latest = until > now ? interval : undefined;
      staleAt = expiresAt(entry);
      lastEnd = to;
    }
    if (!reported && !latest) {
      latest = add(lastEnd, now, "unobserved", now >= staleAt ? "stale" : "coverage-gap");
    }
    if (latest) current.push(latest);
    intervals.push(...spans);
  }

  if (!hasReachability) {
    const firstGap = gapsFor(timeline, "reachability")[0];
    if (firstGap && firstGap.from <= now) {
      const source = timeline.find((row) => row.kind === "gap" && row.data.feed === "reachability" &&
        row.data.from === firstGap.from && row.source.kind === "host")?.source ?? null;
      const missing = {
        from: firstGap.from,
        to: now,
        durationMs: now - firstGap.from,
        state: "unobserved",
        attribution: "unobserved",
        source,
        reason: "coverage-gap",
      } as const;
      if (missing.durationMs > 0) intervals.push(missing);
      current.push(missing);
    }
  }
  return { intervals: intervals.sort((a, b) => a.from - b.from), current };
}

import { assessWanQuality, type WanProbeTarget, type WanQualitySample, type WanTargetObservation } from "./quality";
import type { WanSpeedPlan, WanSpeedSample } from "./report";
import type { WanTimelineInput } from "./timeline";

type DemoWindow = Pick<WanTimelineInput, "networkId" | "from" | "to" | "maxSampleGapMs" | "correlationWindowMs">;

const MINUTE_MS = 60_000;
const TARGETS: { target: WanProbeTarget; targetId: string; latencyMs: number }[] = [
  { target: "gateway", targetId: "demo-gateway", latencyMs: 2 },
  { target: "external", targetId: "demo-external-1", latencyMs: 24 },
  { target: "external", targetId: "demo-external-2", latencyMs: 30 },
  { target: "dns", targetId: "demo-resolver", latencyMs: 12 },
  { target: "eero-cloud", targetId: "demo-cloud", latencyMs: 35 },
];

export function demoWanHistory(window: DemoWindow): WanTimelineInput & {
  speedSamples: WanSpeedSample[];
  speedPlan: WanSpeedPlan;
} {
  const { networkId, from, to, maxSampleGapMs } = window;
  const origin = "synthetic";
  // Keep incidents stationary throughout a short demo session, even as the sample window advances.
  const fixturePeriod = 15 * MINUTE_MS;
  const anchor = Math.floor(to / fixturePeriod) * fixturePeriod;
  const variation = [...networkId].reduce((total, char) => total + char.charCodeAt(0), 0) % 3;
  const ago = (minutes: number) => anchor - (minutes + variation) * MINUTE_MS;
  const degradation = { from: ago(40), to: ago(37) };
  const dnsIncident = { from: ago(33), to: ago(31) };
  const previousIncident = { from: ago(230), to: ago(221) };
  const gap = { networkId, origin, from: ago(22), to: ago(18) } as const;
  const inside = (at: number, span: { from: number; to: number }) => at >= span.from && at < span.to;
  const samples: WanQualitySample[] = [];

  const firstSlot = Math.ceil(from / maxSampleGapMs) * maxSampleGapMs;
  for (let at = firstSlot; at < to; at += maxSampleGapMs) {
    if (inside(at, gap)) continue;
    const targets = TARGETS.map(({ target, targetId, latencyMs }): WanTargetObservation => {
      if ((target === "dns" && inside(at, dnsIncident)) || (target === "eero-cloud" && inside(at, previousIncident))) {
        return { target, targetId, attempted: 3, received: 0, latencyMs: null, jitterMs: null };
      }
      if (target === "external" && inside(at, degradation)) {
        return { target, targetId, attempted: 3, received: 2, latencyMs: latencyMs + 160, jitterMs: 65 };
      }
      return { target, targetId, attempted: 3, received: 3, latencyMs: latencyMs + variation, jitterMs: 2 };
    });
    samples.push(assessWanQuality({ networkId, origin, observedAt: at, targets }));
  }

  return {
    ...window,
    origin,
    samples,
    events: [
      { networkId, observedAt: ago(39), source: origin, kind: "node", deviceIds: ["Demo office eero"], summary: "Mesh node reported a link change" },
      { networkId, observedAt: ago(38), source: origin, kind: "client-association", deviceIds: ["Demo laptop", "Demo office eero"], summary: "Client joined the office node" },
      { networkId, observedAt: ago(229), source: origin, kind: "firmware", deviceIds: ["Demo gateway"], summary: "Firmware maintenance was observed" },
    ],
    samplingGaps: [gap],
    speedSamples: [
      { networkId, observedAt: ago(12), source: origin, viewpoint: origin, downloadMbps: 880 - variation * 23, uploadMbps: 92 },
      { networkId, observedAt: ago(180), source: origin, viewpoint: origin, downloadMbps: 920 - variation * 23, uploadMbps: 94 },
    ],
    speedPlan: { networkId, source: origin, effectiveFrom: ago(1440) - MINUTE_MS, downloadMbps: 1000, uploadMbps: 100 },
  };
}

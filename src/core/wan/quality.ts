export const WAN_PROBE_ORIGINS = ["synthetic", "desktop-local"] as const;
export type WanProbeOrigin = typeof WAN_PROBE_ORIGINS[number];
export type WanProbeTarget = "gateway" | "external" | "dns" | "eero-cloud";
export type WanTargetLimitation = "cloud-dns-unavailable";
export const WAN_QUALITY_STATES = [
  "healthy", "degraded", "wan-unreachable", "gateway-only", "dns-only", "cloud-only", "target-only", "mixed", "insufficient-data",
] as const;
export type WanQualityState = typeof WAN_QUALITY_STATES[number];

export interface WanTargetObservation {
  target: WanProbeTarget;
  targetId: string;
  attempted: number;
  received: number;
  latencyMs: number | null;
  jitterMs: number | null;
  limitation?: WanTargetLimitation;
}

export interface WanObservation {
  networkId: string;
  /** Scheduled observation time in epoch milliseconds. */
  observedAt: number;
  origin: WanProbeOrigin;
  targets: readonly WanTargetObservation[];
}

export interface WanQualitySample extends WanObservation {
  state: WanQualityState;
}

export const WAN_PROBE_LIMITS = Object.freeze({
  cadenceMs: 30_000,
  attempts: 3,
  targets: 5,
  attemptTimeoutMs: 1_500,
  deadlineMs: 5_000,
  latencyThresholdMs: 180,
  jitterThresholdMs: 60,
});

type TargetState = "healthy" | "degraded" | "unreachable" | "unknown";

function validDuration(value: number | null): boolean {
  return value === null || (Number.isFinite(value) && value >= 0);
}

function targetState(observation: WanTargetObservation): TargetState {
  if (observation.limitation) return "unknown";
  const { attempted, received, latencyMs, jitterMs } = observation;
  if (
    !Number.isSafeInteger(attempted) || attempted <= 0 ||
    !Number.isSafeInteger(received) || received < 0 || received > attempted ||
    !validDuration(latencyMs) || !validDuration(jitterMs) ||
    (received === 0) !== (latencyMs === null) ||
    (received < 2) !== (jitterMs === null)
  ) return "unknown";
  if (received === 0) return "unreachable";
  if (
    received < attempted ||
    (latencyMs !== null && latencyMs >= WAN_PROBE_LIMITS.latencyThresholdMs) ||
    (jitterMs !== null && jitterMs >= WAN_PROBE_LIMITS.jitterThresholdMs)
  ) return "degraded";
  return "healthy";
}

function classify(targets: WanObservation["targets"]): WanQualityState {
  // The classifier expects one observation for each of these roles and two
  // independent external targets. Duplicate IDs cannot corroborate a failure.
  const external = targets.filter((entry) => entry.target === "external");
  const gateway = targets.find((entry) => entry.target === "gateway");
  const dns = targets.find((entry) => entry.target === "dns");
  const cloud = targets.find((entry) => entry.target === "eero-cloud");
  if (targets.length !== 5 || external.length !== 2 || !gateway || !dns || !cloud ||
      new Set(targets.map((entry) => entry.targetId)).size !== targets.length ||
      targets.some((entry) => !entry.targetId.trim())) return "insufficient-data";

  const externalStates = external.map(targetState);
  const gatewayState = targetState(gateway);
  const dnsState = targetState(dns);
  const cloudState = targetState(cloud);
  const states = [...externalStates, gatewayState, dnsState, cloudState];
  if (states.includes("unknown")) return "insufficient-data";

  const unhealthy = states.filter((state) => state !== "healthy").length;
  if (unhealthy === 0) return "healthy";
  if (unhealthy === 1) {
    if (gatewayState !== "healthy") return "gateway-only";
    if (dnsState !== "healthy") return "dns-only";
    if (cloudState !== "healthy") return "cloud-only";
    return "target-only";
  }

  if (
    gatewayState === "healthy" && dnsState === "unreachable" && cloudState === "unreachable" &&
    externalStates.every((state) => state === "unreachable")
  ) return "wan-unreachable";
  if (
    gatewayState === "healthy" && externalStates.every((state) => state !== "healthy") &&
    externalStates.includes("degraded")
  ) return "degraded";
  return "mixed";
}

export function assessWanQuality(observation: WanObservation): WanQualitySample {
  return { ...observation, state: classify(observation.targets) };
}

export interface WanProbeEndpoint {
  target: WanProbeTarget;
  /** Opaque, configured target identifier. The injected transport resolves it. */
  targetId: string;
}

export interface WanProbeConfig {
  networkId: string;
  origin: WanProbeOrigin;
  targets: readonly WanProbeEndpoint[];
  /** Defaults to the minimum permitted cadence. */
  cadenceMs?: number;
}

export type WanProbeResult =
  | { outcome: "reply"; latencyMs: number }
  | { outcome: "no-reply" }
  | { outcome: "unavailable"; limitation?: WanTargetLimitation };

/** Performs one attempt at this endpoint and stops when its signal aborts. */
export type WanProbeTransport = (
  endpoint: Readonly<WanProbeEndpoint>,
  signal: AbortSignal,
) => Promise<WanProbeResult>;

const unavailable = { outcome: "unavailable" } as const;

async function probeAttempt(
  endpoint: WanProbeEndpoint,
  transport: WanProbeTransport,
  signal: AbortSignal,
): Promise<WanProbeResult> {
  if (signal.aborted) return unavailable;

  const attempt = new AbortController();
  const cancel = () => attempt.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, WAN_PROBE_LIMITS.attemptTimeoutMs);
  try {
    const canceled = new Promise<WanProbeResult>((resolve) => {
      attempt.signal.addEventListener("abort", () => resolve(unavailable), { once: true });
    });
    return await Promise.race([canceled, transport(endpoint, attempt.signal)]);
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

async function observeTarget(
  endpoint: WanProbeEndpoint,
  transport: WanProbeTransport,
  signal: AbortSignal,
): Promise<WanTargetObservation> {
  let attempted = 0;
  let meanLatency = 0;
  let meanJitter = 0;
  let limitation: WanTargetLimitation | undefined;
  const latencies: number[] = [];
  for (let index = 0; index < WAN_PROBE_LIMITS.attempts; index++) {
    const result = await probeAttempt(endpoint, transport, signal);
    if (endpoint.target === "eero-cloud" && result.outcome === "unavailable" && result.limitation) {
      limitation = result.limitation;
      break;
    }
    if (result.outcome === "unavailable" ||
        (result.outcome === "reply" && (!Number.isFinite(result.latencyMs) || result.latencyMs < 0))) {
      // A partial series cannot distinguish missing observations from loss.
      return { ...endpoint, attempted: 0, received: 0, latencyMs: null, jitterMs: null };
    }
    attempted++;
    if (result.outcome === "reply") latencies.push(result.latencyMs);
  }

  for (const [index, latency] of latencies.entries()) {
    meanLatency += latency / latencies.length;
    const previous = latencies[index - 1];
    if (previous !== undefined) meanJitter += Math.abs(latency - previous) / (latencies.length - 1);
  }
  return {
    ...endpoint,
    attempted,
    received: latencies.length,
    latencyMs: latencies.length ? meanLatency : null,
    jitterMs: latencies.length > 1 ? meanJitter : null,
    ...(limitation ? { limitation } : {}),
  };
}

/**
 * Create one point-in-time sampler for a configured network. The caller owns
 * scheduling and storage. A skipped or canceled slot returns null.
 */
export function createWanProbeSampler(config: WanProbeConfig, transport: WanProbeTransport) {
  const { networkId, origin, cadenceMs = WAN_PROBE_LIMITS.cadenceMs } = config;
  if (!networkId.trim() || !WAN_PROBE_ORIGINS.includes(origin)) {
    throw new RangeError("WAN probes require an explicit network and supported viewpoint");
  }
  if (!Number.isSafeInteger(cadenceMs) || cadenceMs < WAN_PROBE_LIMITS.cadenceMs) {
    throw new RangeError("WAN probe cadence is below the allowed minimum or invalid");
  }
  if (config.targets.length > WAN_PROBE_LIMITS.targets) {
    throw new RangeError("Too many WAN probe targets");
  }
  const targets = config.targets.map(({ target, targetId }) => Object.freeze({ target, targetId }));
  if (
    targets.some((endpoint) => !endpoint.targetId.trim()) ||
    new Set(targets.map((endpoint) => endpoint.targetId)).size !== targets.length
  ) {
    throw new RangeError("WAN probe targets must have distinct identifiers");
  }

  let lastObservedAt = -Infinity;
  let lastStart = -Infinity;
  let running = false;
  return async (observedAt: number, signal?: AbortSignal): Promise<WanQualitySample | null> => {
    if (!Number.isSafeInteger(observedAt) || observedAt < 0) {
      throw new RangeError("WAN probe observation time must be an epoch timestamp in milliseconds");
    }

    const now = performance.now();
    if (running || signal?.aborted || observedAt - lastObservedAt < cadenceMs ||
        now - lastStart < cadenceMs) return null;
    lastObservedAt = observedAt;
    lastStart = now;
    running = true;

    const sample = new AbortController();
    const cancel = () => sample.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(cancel, WAN_PROBE_LIMITS.deadlineMs);
    try {
      const observations = await Promise.all(
        targets.map((endpoint) => observeTarget(endpoint, transport, sample.signal)),
      );
      if (signal?.aborted) return null;
      return assessWanQuality({ networkId, observedAt, origin, targets: observations });
    } finally {
      running = false;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
    }
  };
}

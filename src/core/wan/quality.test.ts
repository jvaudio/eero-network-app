import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assessWanQuality,
  createWanProbeSampler,
  WAN_PROBE_LIMITS,
  type WanObservation,
  type WanProbeEndpoint,
  type WanProbeTransport,
  type WanQualityState,
  type WanTargetObservation,
} from "./quality";

const time = 1_759_000_000_000;
const endpoints = [
  { target: "gateway", targetId: "synthetic-gateway" },
  { target: "external", targetId: "synthetic-a" },
  { target: "external", targetId: "synthetic-b" },
  { target: "dns", targetId: "synthetic-dns" },
  { target: "eero-cloud", targetId: "synthetic-cloud" },
] as const satisfies readonly WanProbeEndpoint[];
const config = { networkId: "synthetic-site", origin: "synthetic", targets: endpoints } as const;
const baseline = { attempted: 3, received: 3, latencyMs: 24, jitterMs: 3 };
const down = { received: 0, latencyMs: null, jitterMs: null };
const missing = { ...down, attempted: 0 };
const partialLoss = { received: 2 };
const slow = { latencyMs: 185 };
const jittery = { jitterMs: 64 };

function fixture(
  changes: Partial<Record<string, Partial<WanTargetObservation>>> = {},
  observedAt = time,
): WanObservation {
  return {
    networkId: config.networkId,
    origin: config.origin,
    observedAt,
    targets: endpoints.map((endpoint) => ({ ...endpoint, ...baseline, ...changes[endpoint.targetId] })),
  };
}

describe("WAN quality classification", () => {
  const scenarios: [WanQualityState, WanObservation][] = [
    ["healthy", fixture()],
    ["degraded", fixture({ "synthetic-a": partialLoss, "synthetic-b": partialLoss })],
    ["degraded", fixture({ "synthetic-a": slow, "synthetic-b": slow })],
    ["degraded", fixture({ "synthetic-a": jittery, "synthetic-b": jittery })],
    ["wan-unreachable", fixture({
      "synthetic-a": down, "synthetic-b": down, "synthetic-dns": down, "synthetic-cloud": down,
    })],
    ["gateway-only", fixture({ "synthetic-gateway": down })],
    ["dns-only", fixture({ "synthetic-dns": down })],
    ["cloud-only", fixture({ "synthetic-cloud": down })],
    ["target-only", fixture({ "synthetic-a": down })],
    ["target-only", fixture({ "synthetic-a": partialLoss })],
    ["mixed", fixture({ "synthetic-a": down, "synthetic-b": down })],
    ["mixed", fixture(Object.fromEntries(endpoints.map(({ targetId }) => [targetId, down])))],
    ["insufficient-data", fixture({ "synthetic-a": down, "synthetic-b": missing })],
    ["insufficient-data", fixture({ "synthetic-b": { targetId: "synthetic-a" } })],
    ["insufficient-data", fixture({ "synthetic-b": { received: 4 } })],
    ["insufficient-data", fixture({ "synthetic-b": { latencyMs: null } })],
    ["insufficient-data", fixture({ "synthetic-b": { received: 1 } })],
    ["insufficient-data", { ...fixture(), targets: fixture().targets.slice(0, -1) }],
  ];
  it.each(scenarios)("classifies %s from the supplied targets", (state, observation) => {
    expect(assessWanQuality(observation)).toEqual({ ...observation, state });
  });

  it("preserves scheduled slots and viewpoint through degradation and recovery", () => {
    const interval = WAN_PROBE_LIMITS.cadenceMs;
    const observations = [
      fixture({}, time),
      fixture({ "synthetic-a": partialLoss, "synthetic-b": partialLoss }, time + interval),
      fixture({ "synthetic-b": missing }, time + 2 * interval),
      fixture({}, time + 3 * interval),
    ];
    expect(observations.map(assessWanQuality)).toMatchObject(
      ["healthy", "degraded", "insufficient-data", "healthy"].map((state, index) => ({
        networkId: config.networkId,
        origin: config.origin,
        observedAt: time + index * interval,
        state,
      })),
    );
  });
});

describe("WAN probe sampler", () => {
  afterEach(() => vi.useRealTimers());

  it("retains earlier cloud replies if a later lookup limits classification", async () => {
    let cloudAttempts = 0;
    const sample = await createWanProbeSampler(config, async ({ target }) => {
      if (target === "eero-cloud" && ++cloudAttempts > 1) {
        return { outcome: "unavailable", limitation: "cloud-dns-unavailable" };
      }
      return { outcome: "reply", latencyMs: 18 };
    })(time);
    expect(sample?.state).toBe("insufficient-data");
    expect(sample?.targets.find(({ target }) => target === "eero-cloud")).toMatchObject({
      attempted: 1, received: 1, latencyMs: 18, limitation: "cloud-dns-unavailable",
    });
  });

  it("calls only configured endpoints and enforces both slot time and elapsed cadence", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const transport = vi.fn<WanProbeTransport>().mockResolvedValue({ outcome: "reply", latencyMs: 18 });
    const sample = createWanProbeSampler(config, transport);

    await expect(sample(time)).resolves.toMatchObject({ observedAt: time, state: "healthy" });
    expect(transport.mock.calls.map(([endpoint]) => endpoint)).toEqual(
      Array.from({ length: WAN_PROBE_LIMITS.attempts }, () => endpoints).flat(),
    );
    await expect(sample(time + WAN_PROBE_LIMITS.cadenceMs)).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(WAN_PROBE_LIMITS.cadenceMs);
    await expect(sample(time + 1)).resolves.toBeNull();
    await expect(sample(time + WAN_PROBE_LIMITS.cadenceMs)).resolves.toMatchObject({ state: "healthy" });
    expect(transport).toHaveBeenCalledTimes(2 * WAN_PROBE_LIMITS.attempts * endpoints.length);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("measures loss, mean RTT, and mean successive RTT difference", async () => {
    const values = new Map([
      ["synthetic-a", [20, null, 40]],
      ["synthetic-b", [20, 40, 30]],
    ]);
    const transport: WanProbeTransport = async ({ targetId }) => {
      const series = values.get(targetId);
      if (!series) return { outcome: "reply", latencyMs: 24 };
      const value = series.shift();
      return value == null ? { outcome: "no-reply" } : { outcome: "reply", latencyMs: value };
    };
    const sample = await createWanProbeSampler(config, transport)(time);
    expect(sample?.state).toBe("target-only");
    expect(sample?.targets.slice(1, 3)).toMatchObject([
      { attempted: 3, received: 2, latencyMs: 30, jitterMs: 20 },
      { attempted: 3, received: 3, latencyMs: 30, jitterMs: 15 },
    ]);
  });

  it("reports explicit no replies as available evidence", async () => {
    const transport: WanProbeTransport = async ({ target }) => target === "gateway"
      ? { outcome: "reply", latencyMs: 20 }
      : { outcome: "no-reply" };
    const sample = await createWanProbeSampler(config, transport)(time);
    expect(sample?.state).toBe("wan-unreachable");
    expect(sample?.targets[1]).toMatchObject({ attempted: 3, received: 0 });
  });

  it("aborts one unresponsive transport call and clears timers without recording endpoint loss", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const transport: WanProbeTransport = async ({ target }, signal) => {
      if (target !== "gateway") return { outcome: "reply", latencyMs: 24 };
      signals.push(signal);
      return new Promise(() => {});
    };
    const sample = createWanProbeSampler(config, transport);
    const pending = sample(time);
    await expect(sample(time + WAN_PROBE_LIMITS.cadenceMs)).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(WAN_PROBE_LIMITS.attemptTimeoutMs);
    await expect(pending).resolves.toMatchObject({
      state: "insufficient-data",
      targets: expect.arrayContaining([
        expect.objectContaining({ target: "gateway", attempted: 0, received: 0 }),
      ]),
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("distinguishes cancellation from a completed sample and aborts all active work", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const transport: WanProbeTransport = async (_endpoint, signal) => {
      signals.push(signal);
      return new Promise(() => {});
    };
    const sample = createWanProbeSampler(config, transport);
    const pending = sample(time, controller.signal);
    controller.abort();

    await expect(pending).resolves.toBeNull();
    expect(signals).toHaveLength(endpoints.length);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a local probe error as missing evidence and does not retry it", async () => {
    const transport = vi.fn<WanProbeTransport>().mockRejectedValue(new Error("local transport unavailable"));
    const sample = await createWanProbeSampler(config, transport)(time);
    expect(sample?.state).toBe("insufficient-data");
    expect(transport).toHaveBeenCalledTimes(endpoints.length);
  });

  it("rejects bursts and duplicate target identities in configuration", () => {
    const transport = vi.fn<WanProbeTransport>();
    expect(() => createWanProbeSampler({ ...config, cadenceMs: 1 }, transport)).toThrow(RangeError);
    expect(() => createWanProbeSampler({ ...config, networkId: " " }, transport)).toThrow(RangeError);
    expect(() => createWanProbeSampler({ ...config, targets: [...endpoints, endpoints[0]] }, transport))
      .toThrow(RangeError);
    expect(() => createWanProbeSampler({ ...config, targets: [endpoints[0], endpoints[0]] }, transport))
      .toThrow(RangeError);
    expect(transport).not.toHaveBeenCalled();
  });
});

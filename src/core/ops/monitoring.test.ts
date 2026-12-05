import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { createFakeEero } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createEeroBackend } from "../eero/backend";
import { createEngine } from "../engine";
import { createMonitoringCollector } from "../monitoring/collector";
import { fileMonitoringStore } from "../monitoring/store";
import { encodeWanMonitoringObservation, FIXTURE_WAN_VIEWPOINT } from "../wan/monitoring";
import { assessWanQuality } from "../wan/quality";
import { createOperationsConfigStore } from "./config-store";
import { loadOperationsDestinations } from "./destination-config";
import { siteWanEvidence } from "./monitoring";

const first = "100001";
const second = "100002";

it("collects site alerts through MON, restores rules and checkpoints, and sends only explicit loopback opt-in", async ({ skip }) => {
  const root = await mkdtemp(join(tmpdir(), "eero-ops-restart-"));
  const bodies: string[] = [];
  const sink = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", chunk => { body += chunk; });
    request.on("end", () => {
      bodies.push(body);
      response.writeHead(204).end();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => sink.once("error", reject).listen(0, "127.0.0.1", resolve)).catch(error => {
      if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) skip("Loopback binding not available");
      throw error;
    });
    const endpoint = `http://127.0.0.1:${(sink.address() as AddressInfo).port}/alert`;
    const options = { allowLoopbackFixtures: true };
    const configuration = createOperationsConfigStore(join(root, "ops"), options);
    const allowlist = join(root, "destinations.json");
    const { writeFile } = await import("node:fs/promises");
    expect(await loadOperationsDestinations(allowlist, options)).toEqual([]);
    await writeFile(allowlist, JSON.stringify({ version: 1, destinations: [{ kind: "webhook", endpoint }] }), { mode: 0o600 });
    const allowedDestinations = await loadOperationsDestinations(allowlist, options);

    let now = 120_000;
    let latency = 20;
    const fake = createFakeEero();
    const token = fake.signIn();
    const secrets: SecretStore = { load: async () => token, save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
    const clock = { now: () => now, setTimeout, clearTimeout };
    const createSession = () => {
      const backend = createEeroBackend({ origin: fake.origin, fetch: fake.fetch, secrets });
      const monitoring = fileMonitoringStore(join(root, "monitor"), { now: () => now });
      const engine = createEngine({
        backend, monitoring, clock: () => now,
        operationsOptions: {
          configuration: createOperationsConfigStore(join(root, "ops"), options),
          allowedDestinations, delivery: options,
          authorize: async site => (await backend.network.permissions(site.id)).role === "owner",
        },
      });
      const operations = engine.operations!;
      const collector = createMonitoringCollector({
        store: monitoring, clock, intervalMs: 30_000,
        listNetworks: () => operations.collectionSites(),
        async collect(networkId, observedAt) {
          const targets = (["gateway", "external", "external", "dns", "eero-cloud"] as const).map((target, index) => ({
            target, targetId: String(index + 1), attempted: 3, received: 3,
            latencyMs: networkId === first ? latency : 180, jitterMs: 0,
          }));
          return [encodeWanMonitoringObservation(
            assessWanQuality({ networkId, observedAt, origin: "synthetic", targets }),
            { kind: "fake", viewpoint: FIXTURE_WAN_VIEWPOINT },
            observedAt,
          )];
        },
        async afterCollect(siteId) {
          const { measurements } = await siteWanEvidence(monitoring, "fake", siteId, now);
          await operations.consumeCollected(siteId, measurements, () => true);
        },
      });
      return { engine, operations, monitoring, collector };
    };
    const rule = {
      id: "wan-latency", siteId: first, metric: "latencyMs",
      threshold: 100, recoveryThreshold: 60, durationMs: 30_000, maxSampleAgeMs: 90_000,
    };
    const firstHost = createSession();
    for (const id of [first, second]) await firstHost.monitoring.update(id, site => { site.preferences.enabled = true; });
    expect(await firstHost.engine.execute("ops.rule.set", { rule })).toMatchObject({ ok: true });
    const delivery = { siteId: first, kind: "webhook", endpoint };
    expect(await firstHost.engine.execute("ops.delivery.set", delivery)).toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    expect(bodies).toHaveLength(0);
    await firstHost.collector.runOnce();

    now += 30_000;
    latency = 180;
    await firstHost.collector.runOnce();
    expect((await configuration.read("FAKE0LOG01", first)).events).toEqual([]);
    await firstHost.collector.stop();

    const secondHost = createSession();
    expect(await secondHost.engine.execute("ops.delivery.set", { ...delivery, confirm: true })).toMatchObject({ ok: true });
    now += 30_000;
    // A restart gap must reset the qualifying duration.
    await secondHost.collector.runOnce();
    expect((await configuration.read("FAKE0LOG01", first)).events).toEqual([]);
    expect(bodies).toHaveLength(0);
    now += 30_000;
    await secondHost.collector.runOnce();
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    const breach = (await configuration.read("FAKE0LOG01", first)).events[0]!;
    expect(breach.kind).toBe("breach");
    expect(await secondHost.engine.execute("ops.incident.acknowledge", { siteId: first, ruleId: rule.id, incidentId: breach.id })).toMatchObject({ ok: true });
    expect(bodies[0]).not.toMatch(/FAKE0LOG01|100001|wan-latency|127\.0\.0\.1/);
    expect((await configuration.read("FAKE0LOG01", second)).events).toEqual([]);
    expect((await configuration.read("different-account", first)).rules).toEqual([]);
    await secondHost.collector.stop();

    const thirdHost = createSession();
    expect(await thirdHost.engine.execute("ops.site.get", { siteId: first })).toMatchObject({
      ok: true, result: { rules: [{ rule, incident: { acknowledged: true } }] },
    });
    now += 30_000;
    await thirdHost.collector.runOnce();
    expect(bodies).toHaveLength(1);
    now += 30_000;
    latency = 20;
    await thirdHost.collector.runOnce();
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(JSON.parse(bodies[1] ?? "{}")).toMatchObject({ kind: "recovery" });
    expect(fake.writes).toHaveLength(0);
    await thirdHost.collector.stop();
  } finally {
    if (sink.listening) await new Promise<void>(resolve => sink.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

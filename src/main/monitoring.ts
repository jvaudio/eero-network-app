import type { Engine } from "../core/engine";
import { siteWanEvidence } from "../core/ops/monitoring";
import type { Permissions } from "../core/model";
import { claimMonitoringAlert } from "../core/monitoring/alerts";
import { createMonitoringCollector } from "../core/monitoring/collector";
import { createMonitoringSource, demoMonitoringProbe, MONITORING_INTERVAL_MS } from "../core/monitoring/source";
import { createSpeedScheduler } from "../core/monitoring/speed";
import { permissionFor } from "../core/spec";
import { createWanConfigCollector } from "../core/wan/configHistory";
import { createFixtureWanCollector } from "../core/wan/demo";
import type { NotifyHost } from "./notify";

export function startAppMonitoring(engine: Engine, notify: NotifyHost | undefined) {
  const store = engine.monitoring;
  const fixture = engine.backend.kind === "demo" || engine.backend.fake === true;
  const source = createMonitoringSource({ engine, store, probe: fixture ? demoMonitoringProbe : undefined });
  const captureWan = fixture ? createFixtureWanCollector(engine.backend.kind === "demo" ? "demo" : "fake") : undefined;
  const captureConfig = createWanConfigCollector(engine, engine.backend.kind === "demo" ? "demo" : fixture ? "fake" : "eero-cloud");
  let active = true;
  const scheduler = createSpeedScheduler({
    engine, store, canSend: () => active,
    source: { kind: engine.backend.kind === "demo" ? "demo" : fixture ? "fake" : "eero-cloud" },
    mayStart: fixture ? undefined : async (networkId) => {
      const permissions = await engine.execute<Permissions>("network.permissions", { networkId });
      return active && permissions.ok && permissionFor(permissions.result, "network")?.update === true;
    },
  });
  const collector = createMonitoringCollector({
    store,
    ...source,
    listNetworks: () => engine.operations?.collectionSites() ?? source.listNetworks(),
    async collect(networkId, at) {
      const observations = await source.collect(networkId, at);
      const wan = await captureWan?.(networkId, at);
      if (wan) observations.push(wan);
      const config = await captureConfig(networkId, at);
      if (config) observations.push(config);
      return observations;
    },
    lease: true,
    intervalMs: MONITORING_INTERVAL_MS,
    async afterCollect(networkId) {
      if (!active) return;
      if (engine.operations) {
        // A local alert storage failure cannot interrupt other collector consumers.
        try {
          const kind = engine.backend.kind === "demo" ? "demo" : fixture ? "fake" : "host";
          const evidence = await siteWanEvidence(store, kind, networkId, Date.now());
          await engine.operations.consumeCollected(networkId, evidence.measurements, () => active);
        } catch {
          // The Sites command reports a configuration read failure without private values.
        }
      }
      await scheduler.run(networkId);
      if (!active || !notify) return;
      const settings = await engine.execute<{ desktopNotifications: Record<string, { enabled?: boolean }> }>("app.settings.get");
      if (!active || !settings.ok || settings.result.desktopNotifications[networkId]?.enabled === false) return;
      const alert = await claimMonitoringAlert(store, networkId, Date.now(), MONITORING_INTERVAL_MS * 3);
      if (active && alert) {
        notify.show(alert, () => notify.open({ networkId, target: "/internet/monitoring" }));
      }
    },
  });

  const removeSessionListener = engine.onEvent((event) => {
    if (event.type !== "session.changed") return;
    signedOut = event.state === "signed_out";
    reconcile();
  });
  let sleeping = false;
  let signedOut = false;
  const controller = {
    // Resolve independent suspension reasons before allowing background work.
    power(suspended: boolean) {
      sleeping = suspended;
      reconcile();
    },
    wake() {
      if (active) void collector.runOnce();
    },
    async stop() {
      active = false;
      engine.operations?.clear();
      removeSessionListener();
      await collector.stop();
    },
  };

  function reconcile() {
    active = !sleeping && !signedOut;
    if (active) collector.resume();
    else {
      engine.operations?.clear();
      void collector.suspend(sleeping ? "sleep" : "source-unavailable");
    }
  }

  collector.start();
  return controller;
}

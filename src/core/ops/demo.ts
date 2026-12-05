import type { Backend } from "../backend";
import { healthIssues } from "../commands/network";
import type { AlertMeasurement } from "./alerts";
import type { OperationsSource } from "./operations";
import { readProviderSidecar, type SiteProviderSidecar } from "./provider";
import type { SiteHealthReading } from "./sites";

export function demoOperationsSource(backend: Backend, now: () => number, sidecar?: SiteProviderSidecar, withInventory = false): OperationsSource {
  return {
    async membership() {
      if (!(await backend.auth.status()).signedIn) return [];
      const [sites, account] = await Promise.all([
        backend.network.list(),
        sidecar || withInventory ? backend.account.get() : null,
      ]);
      return sites.map(site => ({
        id: site.id,
        name: site.nickname || site.name || "Unnamed site",
        manageAlerts: site.role === "owner",
        accountId: account?.id,
      }));
    },
    async read({ accountId, id: siteId }, signal) {
      const [network, eeros, devices] = await Promise.all([
        backend.network.health(siteId),
        backend.eero.list(siteId),
        backend.device.list(siteId),
      ]);
      const problems = healthIssues(network, eeros, devices).map(problem => ({
        id: JSON.stringify([problem.kind, problem.eeroId]),
        label: problem.kind === "network_offline" ? "Site offline" : problem.kind === "eero_offline" ? "eero offline" : "Weak mesh link",
        deviceId: problem.eeroId ?? undefined,
      }));
      const health: SiteHealthReading["health"] =
        network.status === "online" ? (problems.length ? "degraded" : "healthy") :
          network.status === "updating" ? "degraded" : network.status;
      const at = now();
      const loss = network.internet.ispUp === null ? null : network.internet.ispUp ? (health === "degraded" ? 10 : 0) : 100;
      const measurements: AlertMeasurement[] = [
        { siteId, at, metric: "lossPercent", value: loss },
        { siteId, at, metric: "latencyMs", value: loss === 0 ? 20 : loss === 10 ? 140 : null },
        { siteId, at, metric: "jitterMs", value: loss === 0 ? 4 : loss === 10 ? 24 : null },
        { siteId, at, metric: "gatewayUnreachable", value: health === "unknown" ? null : Number(health === "offline") },
      ];
      const mode = sidecar && accountId
        ? await backend.network.capabilities(siteId).then(result => result.mode, () => null)
        : null;
      const upstream = sidecar && accountId && mode === "bridged"
        ? await readProviderSidecar(sidecar, accountId, siteId, signal)
        : null;
      return {
        health,
        problems,
        // Demo health fixtures have no correlated incident observations.
        recentIncidents: null,
        firmware: eeros.find(eero => eero.isGateway)?.firmware ?? null,
        measurements,
        upstream,
      };
    },
  };
}

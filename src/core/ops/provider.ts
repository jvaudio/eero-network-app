import type { SiteOperationsBackend } from "../backend";
import { BackendError, CommandError } from "../errors";
import type { OperationsSource } from "./operations";
import { SiteAccessRevoked, type SiteProviderHealth, type SiteHealthDetail } from "./sites";

export type SiteProviderSidecar = {
  read(scope: Readonly<{ accountId: string; siteId: string; connectionMode: "bridged" }>, signal: AbortSignal):
    Promise<Omit<SiteProviderHealth, "provider"> | null>;
};

const SIDECAR_BUDGET_MS = 600;

export async function readProviderSidecar(
  sidecar: SiteProviderSidecar,
  accountId: string,
  siteId: string,
  signal: AbortSignal,
): Promise<SiteProviderHealth | null> {
  const deadline = new AbortController();
  const active = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), SIDECAR_BUDGET_MS);
  let onAbort!: () => void;
  try {
    if (active.aborted) return null;
    const abort = new Promise<null>(resolve => {
      onAbort = () => resolve(null);
      active.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([sidecar.read({ accountId, siteId, connectionMode: "bridged" }, active), abort]);
    if (!result) return null;
    return { provider: "unifi", health: result.health, observedAt: result.observedAt };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (onAbort) active.removeEventListener("abort", onAbort);
  }
}

/** Runs a sidecar from the same authoritative eero membership and primary reading. */
export function providerOperationsSource(
  primary: SiteOperationsBackend,
  sidecar?: SiteProviderSidecar,
  incidents?: (siteId: string) => Promise<readonly SiteHealthDetail[] | null>,
): OperationsSource {
  return {
    async membership(signal) {
      const { accountId, sites } = await primary.membership(signal);
      return sites.map(site => ({ ...site, accountId, manageAlerts: false }));
    },
    async read(site, signal) {
      let primaryReading: Awaited<ReturnType<SiteOperationsBackend["read"]>>;
      try {
        primaryReading = await primary.read(site.id, signal);
      } catch (error) {
        const denied = error instanceof CommandError && error.code === "access_denied";
        if (denied || (error instanceof BackendError && error.detail?.status === 403)) throw new SiteAccessRevoked();
        throw error;
      }
      const { connectionMode, ...reading } = primaryReading;
      const accountId = site.accountId;
      const eligible = sidecar && accountId && connectionMode === "bridged";
      const [upstream, recentIncidents] = await Promise.all([
        eligible ? readProviderSidecar(sidecar, accountId, site.id, signal) : null,
        incidents?.(site.id).catch(() => null) ?? reading.recentIncidents,
      ]);
      return { ...reading, recentIncidents, upstream, measurements: [] };
    },
  };
}

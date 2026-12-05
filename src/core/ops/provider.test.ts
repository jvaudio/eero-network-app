import { describe, expect, it, vi } from "vitest";

import { createFakeEero } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { createEeroBackend } from "../eero/backend";
import { createEngine } from "../engine";
import type { SiteProviderSidecar } from "./provider";

function fixture(sidecar?: SiteProviderSidecar, readShareMs?: number) {
  let now = Date.now();
  const fake = createFakeEero();
  const token = fake.signIn();
  const secrets: SecretStore = { load: async () => token, save: async () => "memory", clear: async () => {}, storage: async () => "memory" };
  const backend = createEeroBackend({ origin: fake.origin, fetch: fake.fetch, secrets, readShareMs });
  return {
    fake,
    backend,
    engine: createEngine({ backend, siteProviderSidecar: sidecar, clock: () => now }),
    advance: () => { now += 31_000; },
  };
}

const maple = "100001";
const cabin = "100002";
const accountPath = "/2.2/account";
const networkPath = (id: string) => `/2.2/networks/${id}`;
const query = (id: string) => ({ siteId: id });

describe("app site health over the fake provider", () => {
  it("shares membership and scoped reads across simultaneous command entry points", async () => {
    const { fake, engine } = fixture();
    const [overview, detail, account] = await Promise.all([
      engine.execute("ops.sites.list"),
      engine.execute("ops.site.get", query(maple)),
      engine.execute("account.get"),
    ]);
    expect(overview).toMatchObject({
      ok: true,
      result: [{ id: maple, firmware: expect.any(String) }, { id: cabin, health: "offline" }],
    });
    expect(detail).toMatchObject({ ok: true, result: { site: { id: maple }, canManageAlerts: false, canConfigureDelivery: false } });
    expect(account).toMatchObject({ ok: true });
    expect(fake.log.map(request => request.path).sort()).toEqual([accountPath, networkPath(maple), networkPath(cabin)]);
    expect(fake.stats.maxInFlight).toBeLessThanOrEqual(2);
    expect(await engine.execute("ops.sites.list")).toMatchObject({ ok: true });
    expect(fake.log.filter(request => request.path.startsWith("/2.2/networks/"))).toHaveLength(2);
    expect(await engine.execute("ops.delivery.set", {
      siteId: maple, kind: "webhook", endpoint: "https://example.invalid/alerts", confirm: true,
    })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(fake.writes).toHaveLength(0);
  });

  it("removes revoked membership despite provider read sharing and refuses the detail URL", async () => {
    const { fake, engine } = fixture();
    await engine.execute("ops.sites.list");
    fake.state.account.networks!.data = fake.state.account.networks!.data!.filter(ref => !ref.url?.endsWith(cabin));
    expect(await engine.execute("ops.site.get", query(cabin))).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(await engine.execute("ops.sites.list")).toMatchObject({ ok: true, result: [{ id: maple }] });
    expect(fake.log.filter(request => request.path === networkPath(cabin))).toHaveLength(1);
  });

  it("cancels a revoked site's in-flight request even while another read waits for it", async () => {
    vi.useFakeTimers();
    try {
      const { fake, engine } = fixture(undefined, 0);
      fake.scenarios.hang({ path: new RegExp(`^${networkPath(cabin)}$`) });
      const first = engine.execute("ops.sites.list");
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.stats.inFlight).toBe(1);
      fake.state.account.networks!.data = fake.state.account.networks!.data!.filter(ref => !ref.url?.endsWith(cabin));
      const second = engine.execute("ops.site.get", query(cabin));
      await vi.advanceTimersByTimeAsync(1);
      expect(await first).toMatchObject({ ok: true, result: [{ id: maple }] });
      expect(await second).toMatchObject({ ok: false, error: { code: "access_denied" } });
      expect(fake.stats.inFlight).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("censors a direct site permission denial without hiding another authorized site", async () => {
    const { fake, engine, advance } = fixture();
    await engine.execute("ops.sites.list");
    fake.scenarios.add({ path: new RegExp(`^${networkPath(cabin)}$`) }, { replace: { status: 403, error: "error.access.denied" } });
    advance();
    expect(await engine.execute("ops.sites.list")).toMatchObject({ ok: true, result: [{ id: maple }] });
    expect(await engine.execute("ops.site.get", query(cabin))).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(fake.writes).toHaveLength(0);
  });

  it("leaves completed authorized sites visible and cancels a timed-out fake request", async () => {
    vi.useFakeTimers();
    try {
      const { fake, engine } = fixture(undefined, 0);
      fake.scenarios.hang({ path: new RegExp(`^${networkPath(cabin)}$`) });
      const poll = engine.execute("ops.sites.list");
      await vi.advanceTimersByTimeAsync(4_001);
      expect(await poll).toMatchObject({
        ok: true,
        result: [{ id: maple, freshness: "current" }, { id: cabin, freshness: "unavailable" }],
      });
      expect(fake.stats.inFlight).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes one authorized bridge scope to the sidecar without another eero read", async () => {
    const read = vi.fn<SiteProviderSidecar["read"]>().mockResolvedValue({ health: "healthy", observedAt: null });
    const { fake, engine } = fixture({ read });
    fake.state.networks.get(maple)!.network.connection = { mode: "bridged" };
    const result = await engine.execute("ops.sites.list");
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual({ accountId: "FAKE0LOG01", siteId: maple, connectionMode: "bridged" });
    expect(result).toMatchObject({ ok: true, result: [
      { id: maple, upstream: { provider: "unifi", health: "healthy" } },
      { id: cabin, upstream: null },
    ] });
    expect(fake.log.map(request => request.path).sort()).toEqual([accountPath, networkPath(maple), networkPath(cabin)]);
  });

  it("keeps eero health and cancels a hanging sidecar", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn<SiteProviderSidecar["read"]>().mockImplementation(() => new Promise(() => {}));
      const { fake, engine } = fixture({ read });
      fake.state.networks.get(maple)!.network.connection = { mode: "bridged" };
      const request = engine.execute("ops.site.get", query(maple));
      await vi.advanceTimersByTimeAsync(601);
      expect(await request).toMatchObject({ ok: true, result: { site: { id: maple, freshness: "current", upstream: null } } });
      expect(read.mock.calls[0]?.[1].aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

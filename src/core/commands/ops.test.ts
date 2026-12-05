import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import { createDemoBackend } from "../demo";
import { createEngine, memorySettings } from "../engine";
import { memoryAudit } from "../audit";
import type { AlertRule } from "../ops/alerts";
import type { DeliveryDestination, DeliveryTransport } from "../ops/delivery";
import { SiteOperations, type AuthorizedSite, type OperationsSource } from "../ops/operations";

const first = { id: "synthetic-1", name: "Shared name", manageAlerts: true };
const second = { id: "synthetic-2", name: "Shared name", manageAlerts: false };
const webhook = { kind: "webhook", endpoint: "http://127.0.0.1:43120/alerts" } as const;

const rule: AlertRule = {
  id: "latency-warning", siteId: first.id, metric: "latencyMs",
  threshold: 100, recoveryThreshold: 75, durationMs: 30_000, maxSampleAgeMs: 90_000,
};

function fixture(options?: { destinations: DeliveryDestination[]; useSockets: boolean }) {
  let now = 120_000;
  let sites: AuthorizedSite[] = [first, second];
  let delay = 20;
  let membershipAvailable = true;
  const transport = vi.fn<DeliveryTransport>(async () => "delivered");
  const source: OperationsSource = {
    membership: async () => {
      if (!membershipAvailable) throw new Error("temporary membership failure");
      return sites;
    },
    read: async ({ id: siteId }) => ({
      health: siteId === first.id ? "healthy" : "degraded",
      firmware: siteId === first.id ? "a" : "b",
      recentIncidents: siteId === second.id ? [{ id: "incident-2", label: "Interruption observed" }] : [],
      problems: [],
      measurements: [
        { siteId, metric: "latencyMs", value: delay, at: now },
        { siteId: second.id, metric: "latencyMs", value: Number.MAX_SAFE_INTEGER, at: now },
      ],
    }),
  };
  const operations = new SiteOperations({
    now: () => now,
    source,
    allowedDestinations: options?.destinations ?? [webhook],
    delivery: { transport: options?.useSockets ? undefined : transport, allowLoopbackFixtures: true },
  });
  const audit = memoryAudit();
  const engine = createEngine({ backend: createDemoBackend(), operations, audit });
  return {
    operations, engine, transport, audit,
    setSites: (newSites: AuthorizedSite[]) => { sites = newSites; },
    setMembershipAvailable: (available: boolean) => { membershipAvailable = available; },
    advance: (latency: number) => { now += 31_000; delay = latency; },
  };
}

describe("site operation commands", () => {
  it("keeps same-named sites separate and hides a revoked deep link", async () => {
    const { engine, setSites } = fixture();
    expect(await engine.execute("ops.sites.list")).toMatchObject({
      ok: true,
      result: [{ id: first.id, firmware: "a" }, { id: second.id, firmware: "b" }],
    });
    expect(await engine.execute("ops.site.get", { siteId: second.id })).toMatchObject({
      ok: true, result: { site: { id: second.id, recentIncidents: [{ id: "incident-2" }] }, canManageAlerts: false },
    });
    setSites([first]);
    expect(await engine.execute("ops.site.get", { siteId: second.id })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(await engine.execute("ops.sites.list")).toMatchObject({ ok: true, result: [{ id: first.id }] });
  });

  it("validates rules and denies writes for a site without management permission", async () => {
    const { engine } = fixture();
    expect(await engine.execute("ops.rule.set", { rule: { ...rule, siteId: second.id } })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(await engine.execute("ops.rule.set", { rule: { ...rule, threshold: -20 } })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect(await engine.execute("ops.rule.set", { rule: { ...rule, recoveryThreshold: 110 } })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect(await engine.execute("ops.rule.set", { rule })).toEqual({ ok: true, result: { saved: true } });
  });

  it("requires an explicit allowlisted opt-in before dispatch and sends no events from a query", async () => {
    const { engine, operations, transport, advance, audit } = fixture();
    await engine.execute("ops.rule.set", { rule });
    const config = { siteId: first.id, ...webhook };
    expect(await engine.execute("ops.delivery.set", config)).toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    expect(await engine.execute("ops.delivery.set", {
      ...config, endpoint: "https://example.invalid/private-path", confirm: true,
    })).toMatchObject({ ok: false, error: { code: "bad_params" } });
    expect(await engine.execute("ops.delivery.set", { ...config, confirm: true })).toEqual({ ok: true, result: { enabled: true } });
    expect(JSON.stringify(audit.entries)).not.toContain(webhook.endpoint);
    expect(JSON.stringify(audit.entries)).not.toContain("private-path");

    advance(180);
    await operations.refresh();
    advance(180);
    await engine.execute("ops.site.get", { siteId: first.id });
    expect(transport).not.toHaveBeenCalled();
    await operations.refresh();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const projected = transport.mock.calls[0]![1];
    expect(projected).toContain('"kind":"breach"');
    expect(projected).not.toContain(first.id);
    expect(projected).not.toContain(rule.id);

    const details = await operations.detail(first.id);
    const incidentId = details.rules[0]?.incident?.id;
    expect(incidentId).toBeDefined();
    expect(await engine.execute("ops.incident.acknowledge", { siteId: first.id, ruleId: rule.id, incidentId })).toMatchObject({ ok: true });
    expect((await operations.detail(first.id)).rules[0]?.incident?.acknowledged).toBe(true);
    advance(30);
    await operations.refresh();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    expect(transport.mock.calls[1]![1]).toContain('"kind":"recovery"');
  });

  it("delivers only enabled site events to local HTTP and TCP sinks", async ({ skip }) => {
    const payloads: { kind: "webhook" | "syslog"; body: string }[] = [];
    const http = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", chunk => { body += chunk; });
      request.on("end", () => {
        payloads.push({ kind: "webhook", body });
        response.writeHead(204).end();
      });
    });
    const tcp = createTcpServer(socket => {
      let body = "";
      socket.setEncoding("utf8").on("data", chunk => { body += chunk; });
      socket.on("end", () => { payloads.push({ kind: "syslog", body }); });
    });
    const listen = async (server: typeof http | typeof tcp) => {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      return (server.address() as AddressInfo).port;
    };
    try {
      let httpPort: number;
      let tcpPort: number;
      try {
        httpPort = await listen(http);
        tcpPort = await listen(tcp);
      } catch (error) {
        if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) skip("Loopback binding not available");
        throw error;
      }
      const destinations: DeliveryDestination[] = [
        { kind: "webhook", endpoint: `http://127.0.0.1:${httpPort}/receive` },
        { kind: "syslog", endpoint: `tcp://127.0.0.1:${tcpPort}` },
      ];
      const { engine, operations, advance } = fixture({ destinations, useSockets: true });
      await engine.execute("ops.rule.set", { rule: { ...rule, durationMs: 0 } });
      advance(200);
      await operations.refresh();
      expect(payloads).toEqual([]);
      for (const destination of destinations) {
        expect(await engine.execute("ops.delivery.set", { siteId: first.id, ...destination, confirm: true })).toMatchObject({ ok: true });
      }
      advance(20);
      await operations.refresh();
      await vi.waitFor(() => expect(payloads).toHaveLength(2));
      for (const message of payloads) {
        expect(message.body).toContain('"kind":"recovery"');
        expect(message.body).not.toContain("Shared name");
        expect(message.body).not.toContain(first.id);
        expect(message.body).not.toContain(rule.id);
      }
      const status = await operations.detail(first.id);
      expect(status.delivery).toEqual([
        { kind: "webhook", result: { status: "delivered", attempts: 1 } },
        { kind: "syslog", result: { status: "delivered", attempts: 1 } },
      ]);
    } finally {
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      if (tcp.listening) await new Promise<void>(resolve => tcp.close(() => resolve()));
    }
  });

  it("pauses access during membership loss and discards old data on a session reset", async () => {
    const { engine, operations, setMembershipAvailable } = fixture();
    await engine.execute("ops.rule.set", { rule });
    setMembershipAvailable(false);
    expect(await engine.execute("ops.site.get", { siteId: first.id })).toMatchObject({ ok: false, error: { code: "network_error" } });
    setMembershipAvailable(true);
    expect((await operations.detail(first.id)).rules).toHaveLength(1);
    operations.clear();
    expect((await operations.detail(first.id)).rules).toHaveLength(0);
  });

  it("applies CLI and MCP grants before touching the operations source", async () => {
    const { operations } = fixture();
    const engine = createEngine({
      backend: createDemoBackend(), operations, surface: "mcp", enforceAccess: true,
      settings: memorySettings({ mcpAccess: "read" }),
    });
    expect(await engine.execute("ops.rule.set", { rule })).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(await engine.execute("ops.sites.list")).toMatchObject({ ok: true });
  });
});

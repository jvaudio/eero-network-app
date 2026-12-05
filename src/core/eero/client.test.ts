import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeEero, type FakeEero, fail, ok, type Route } from "../../../test/fake-eero/server";
import type { SecretStore } from "../backend";
import { BackendError } from "../errors";
import { createEeroBackend } from "./backend";
import { EeroClient, type EeroClientOptions, READ_SHARE_MS, type RequestLogEntry, withBoundEeroSession } from "./client";
import { RateLimiter } from "./ratelimit";
import { asList } from "./raw";
import { checkOrigin, deviceWritePath, idFromUrl, networkPath, redactPath, resolveUrl } from "./urls";

// ---------------------------------------------------------------------------
// Harness

function memorySecrets(initial: string | null = null) {
  let token = initial;
  const saves: string[] = [];
  let clears = 0;
  const store: SecretStore = {
    load: async () => token,
    save: async (t) => {
      token = t;
      saves.push(t);
      return "keychain";
    },
    clear: async () => {
      token = null;
      clears++;
    },
    storage: async () => "keychain",
  };
  return { store, saves, clears: () => clears, current: () => token };
}

/** Test-only routes: a query, a write, and a device resource that ignores /2.2/ writes like eero does. */
const testRoutes: Route[] = [
  { method: "GET", path: "/test/echo", handle: ({ req }) => ok({ query: Object.fromEntries(req.query), encoding: req.encoding }) },
  { method: "GET", path: "/test/bare", handle: () => ok([{ id: 1 }, { id: 2 }]) },
  { method: "GET", path: "/test/wrapped", handle: () => ok({ data: [{ id: 1 }] }) },
  { method: "PUT", path: "/test/write", handle: ({ req }) => ok({ encoding: req.encoding, body: req.body }) },
  { method: "POST", path: "/test/empty", handle: ({ req }) => ok({ encoding: req.encoding, raw: req.rawBody }) },
  {
    method: "PUT",
    path: "/networks/:net/devices/:mac",
    handle: ({ req, params, network }) => {
      const net = network(params.net ?? "");
      const device = net.devices.find((d) => d.mac?.replace(/:/g, "") === params.mac);
      if (!device) return fail(404, "error.device.not.found");
      if (req.version !== "2.2" && typeof req.body.paused === "boolean") device.paused = req.body.paused;
      return ok(device);
    },
  },
];

type Setup = { fake: FakeEero; client: EeroClient; secrets: ReturnType<typeof memorySecrets>; logs: RequestLogEntry[]; token: string };

function setup(opts: { signedIn?: boolean; client?: Partial<EeroClientOptions> } = {}): Setup {
  const fake = createFakeEero({ routes: testRoutes });
  const token = fake.signIn();
  const secrets = memorySecrets(opts.signedIn === false ? null : token);
  const logs: RequestLogEntry[] = [];
  const client = new EeroClient({ secrets: secrets.store, origin: fake.origin, fetch: fake.fetch, onLog: (e) => logs.push(e), ...opts.client });
  return { fake, client, secrets, logs, token };
}

/** A GET; pass `n` to make it differ from other echoes, which it would otherwise share an answer with. */
const echo = (client: EeroClient, n?: number) => client.request<{ query: Record<string, string> }>({ method: "GET", path: "/2.2/test/echo", query: { n } });
const write = (client: EeroClient, body: Record<string, unknown> = { a: 1 }) => client.request({ method: "PUT", path: "/2.2/test/write", body });

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err instanceof BackendError ? err.code : `thrown: ${String(err)}`;
  }
}

function useFakeTimers() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

// ---------------------------------------------------------------------------

describe("urls", () => {
  it("accepts only eero's origin or a loopback fake", () => {
    expect(checkOrigin("https://api-user.e2ro.com/")).toBe("https://api-user.e2ro.com");
    expect(checkOrigin("http://127.0.0.1:4321")).toBe("http://127.0.0.1:4321");
    expect(() => checkOrigin("https://evil.example")).toThrow();
    expect(() => checkOrigin("http://10.0.0.5")).toThrow();
    expect(() => checkOrigin("https://127.0.0.1")).toThrow();
  });

  it("refuses links to another host or outside the versioned API", () => {
    const origin = "https://api-user.e2ro.com";
    expect(resolveUrl("/2.2/networks/1", origin).href).toBe("https://api-user.e2ro.com/2.2/networks/1");
    expect(resolveUrl("https://api-user.e2ro.com/2.2/eeros/5", origin, "2.3").pathname).toBe("/2.3/eeros/5");
    for (const bad of ["https://evil.example/2.2/account", "//evil.example/2.2/account", "/3.0/account", "/account", "https://user:pw@api-user.e2ro.com/2.2/x"]) {
      expect(() => resolveUrl(bad, origin)).toThrow(BackendError);
    }
  });

  it("pins device writes to /2.3/ and redacts ids", () => {
    expect(deviceWritePath("100001", "0A:1B:2C:00:00:01")).toBe("/2.3/networks/100001/devices/0a1b2c000001");
    expect(idFromUrl("/2.2/networks/100001")).toBe("100001");
    expect(redactPath("/2.2/networks/100001/devices/0a1b2c000001?x=1")).toBe("/2.2/networks/:id/devices/:id");
    expect(redactPath("/2.2/eeros/FAKE00LR0001/led")).toBe("/2.2/eeros/:id/led");
  });

  it("parses lists leniently", () => {
    expect(asList([1, 2])).toEqual([1, 2]);
    expect(asList({ data: [1] })).toEqual([1]);
    expect(asList({ devices: [3] }, "devices")).toEqual([3]);
    expect(asList({ members: { data: [4] } }, "members")).toEqual([4]);
    expect(asList(null)).toEqual([]);
    expect(asList({ other: 1 })).toEqual([]);
  });
});

describe("requests", () => {
  it("sends app headers, the cookie, and no body on GET", async () => {
    const { fake, client, token } = setup();
    const res = await client.request<{ query: Record<string, string> }>({ method: "GET", path: "/2.2/test/echo", query: { start: "2026-11-05T00:00:00Z", skip: null } });
    expect(res.query).toEqual({ start: "2026-11-05T00:00:00Z" });
    const entry = fake.log[0];
    expect(entry?.headers["user-agent"]).toMatch(/^eero-ios\//);
    expect(entry?.headers.accept).toBe("application/json");
    expect(entry?.headers["x-accept-language"]).toBe("en-US");
    expect(entry?.headers.cookie).toBe(`s=${token}`);
    expect(entry?.headers["x-user-token"]).toBe(token);
    expect(entry?.body).toBe("");
    await expect(client.request({ method: "GET", path: "/2.2/test/echo", body: { a: 1 } })).rejects.toThrow(/never a body/);
  });

  it("uses a configured User-Agent", async () => {
    const { fake, client } = setup({ client: { userAgent: "eero-android/9.9.9" } });
    await echo(client);
    expect(fake.log[0]?.headers["user-agent"]).toBe("eero-android/9.9.9");
  });

  it("encodes JSON, form and empty-JSON bodies", async () => {
    const { client } = setup();
    expect(await client.request({ method: "PUT", path: "/2.2/test/write", body: { paused: true } })).toEqual({ encoding: "json", body: { paused: true } });
    expect(await client.request({ method: "PUT", path: "/2.2/test/write", body: { led_on: false, colors: ["blue", "white"] }, encoding: "form" })).toEqual({
      encoding: "form",
      body: { led_on: "false", colors: ["blue", "white"] },
    });
    expect(await client.request({ method: "POST", path: "/2.2/test/empty" })).toEqual({ encoding: "empty", raw: '""' });
  });

  it("writes devices on /2.3/; the same write on /2.2/ is ignored by the server", async () => {
    const { fake, client } = setup();
    const device = () => fake.state.networks.get("100001")?.devices.find((d) => d.nickname === "Alex's Phone");
    await client.request({ method: "PUT", path: "/2.2/networks/100001/devices/0a1b2c000001", body: { paused: true } });
    expect(device()?.paused).toBe(false);
    await client.request({ method: "PUT", path: deviceWritePath("100001", device()?.mac ?? ""), body: { paused: true } });
    expect(fake.log.at(-1)?.path).toBe("/2.3/networks/100001/devices/0a1b2c000001");
    expect(device()?.paused).toBe(true);
  });

  it("refuses a url pointing at another host before sending", async () => {
    const { fake, client, logs } = setup();
    await expect(client.request({ method: "GET", path: "https://evil.example/2.2/account" })).rejects.toMatchObject({ code: "eero_error" });
    await expect(client.request({ method: "GET", path: "https://api-user.e2ro.com/2.2/account" })).rejects.toMatchObject({ code: "eero_error" });
    expect(fake.log).toHaveLength(0);
    expect(logs.map((e) => [e.status, e.outcome])).toEqual([
      [null, "error"],
      [null, "error"],
    ]);
    expect(JSON.stringify(logs)).not.toContain("evil.example");
  });

  it("parses bare and wrapped lists", async () => {
    const { client } = setup();
    expect(asList(await client.request({ method: "GET", path: "/2.2/test/bare" }))).toHaveLength(2);
    expect(asList(await client.request({ method: "GET", path: "/2.2/test/wrapped" }))).toHaveLength(1);
  });

  it("treats a meta.code failure inside a 2xx as an error, and an empty body as null data", async () => {
    const { fake, client } = setup();
    fake.scenarios.add({ path: "/test/write" }, { replace: { status: 200, body: JSON.stringify({ meta: { code: 400, error: "error.something" }, data: null }) } });
    await expect(write(client)).rejects.toMatchObject({ code: "eero_error", detail: { status: 400, eeroError: "error.something" } });
    fake.scenarios.add({ path: "/test/write" }, { replace: { status: 204, body: "" } });
    expect(await write(client)).toBeNull();
  });

  it("needs a session for session requests and rejects retired web tokens", async () => {
    const { client, fake } = setup({ signedIn: false });
    await expect(echo(client)).rejects.toMatchObject({ code: "not_signed_in" });
    const secrets = memorySecrets("eero-web-old");
    const retired = new EeroClient({ secrets: secrets.store, origin: fake.origin, fetch: fake.fetch });
    expect((await retired.status()).signedIn).toBe(false);
    expect(secrets.clears()).toBe(1);
    expect(fake.log).toHaveLength(0);
  });
});

describe("auth", () => {
  it("signs in with two steps and keeps the pending token on a wrong code", async () => {
    const { fake, client, secrets } = setup({ signedIn: false });
    await client.startLogin("alex@example.com");
    expect(fake.log[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(fake.log[0]?.body).toBe("login=alex%40example.com");
    expect(fake.log[0]?.headers.cookie).toBeUndefined();
    expect(await client.status()).toEqual({ signedIn: false, pending: true, login: "al***@example.com", storage: "keychain" });

    await expect(client.verifyLogin("000000")).rejects.toMatchObject({ code: "eero_error", detail: { eeroError: "error.code.invalid" } });
    expect((await client.status()).pending).toBe(true);

    await client.verifyLogin("123456");
    const pendingToken = fake.log[1]?.token;
    expect(fake.log[2]?.token).toBe(pendingToken);
    expect(await client.status()).toMatchObject({ signedIn: true, pending: false });
    expect(secrets.saves).toEqual([pendingToken]);
    await echo(client);
    expect(fake.log.at(-1)?.token).toBe(pendingToken);
  });

  it("words a 401 during sign-in as a refused sign-in, not an ended session", async () => {
    const changes: boolean[] = [];
    const { fake, client, logs } = setup({ signedIn: false, client: { onSessionChange: (s) => changes.push(s) } });
    await client.startLogin("alex@example.com");
    fake.scenarios.fail(401, "error.session.invalid", { path: "/login/verify" });
    await expect(client.verifyLogin("123456")).rejects.toMatchObject({
      code: "eero_error",
      message: "eero did not accept this sign-in. Start again to get a new code.",
      detail: { status: 401, eeroError: "error.session.invalid" },
    });
    expect((await client.status()).pending).toBe(false);
    expect(changes).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ path: "/2.2/login/verify", status: 401, eeroError: "error.session.invalid", outcome: "error", code: "eero_error" });
  });

  it("rejects an empty login, and verify without a pending sign-in", async () => {
    const { client } = setup({ signedIn: false });
    await expect(client.startLogin("  ")).rejects.toMatchObject({ code: "bad_params" });
    await expect(client.verifyLogin("123456")).rejects.toMatchObject({ code: "not_signed_in" });
  });

  describe("resend", () => {
    useFakeTimers();
    it("is allowed once a minute; a second resend maps to rate_limited", async () => {
      const { client } = setup({ signedIn: false });
      await client.startLogin("+15550100142");
      expect((await client.status()).login).toBe("***0142");
      await client.resendLogin();
      await expect(client.resendLogin()).rejects.toMatchObject({ code: "rate_limited", detail: { retryAfterSec: 60 } });
      vi.advanceTimersByTime(61_000);
      await client.resendLogin();
      expect((await client.status()).pending).toBe(true);
    });
  });

  it("signs in with Amazon after verifying the account identity", async () => {
    const changes: boolean[] = [];
    const { fake, client, secrets } = setup({ signedIn: false, client: { onSessionChange: (s) => changes.push(s) } });
    const { FAKE_AMAZON_ACCESS } = await import("../../../test/fake-eero/state");
    await client.amazonLogin(FAKE_AMAZON_ACCESS);
    expect(fake.log[0]).toMatchObject({ method: "POST", path: "/2.2/login/amazon" });
    expect(fake.log[0]?.body).toBe(`auth_token=${FAKE_AMAZON_ACCESS}&create_account=false`);
    expect(fake.log[1]).toMatchObject({ method: "GET", path: "/2.2/account" });
    expect(await client.status()).toMatchObject({ signedIn: true, pending: false, login: expect.stringContaining("***") });
    expect(secrets.saves).toHaveLength(1);
    expect(changes).toEqual([true]);
  });

  it("refuses an unlinked Amazon account without ending a previous session", async () => {
    const { fake, client, secrets, token } = setup();
    await expect(client.amazonLogin("not-linked")).rejects.toMatchObject({
      code: "eero_error",
      detail: { eeroError: "error.login.unknown" },
      message: /not linked/,
    });
    expect(secrets.current()).toBe(token);
    expect((await client.status()).signedIn).toBe(true);
    expect(fake.log.at(-1)?.path).toBe("/2.2/login/amazon");
  });

  it("keeps the Amazon not-linked message out of email and phone sign-in", async () => {
    const { fake, client } = setup({ signedIn: false });
    fake.scenarios.add(
      { method: "POST", path: "/login" },
      { replace: { status: 401, body: JSON.stringify({ meta: { code: 401, error: "error.login.unknown" }, data: null }) } },
    );
    const err = await client.startLogin("alex@example.com").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "eero_error", detail: { eeroError: "error.login.unknown" } });
    expect((err as Error).message).not.toMatch(/Amazon/);
  });

  it("refuses a success-shaped Amazon login without account identity and keeps the previous session", async () => {
    const { fake, client, secrets, token } = setup();
    const { FAKE_AMAZON_ACCESS } = await import("../../../test/fake-eero/state");
    fake.scenarios.add(
      { method: "GET", path: "/account" },
      { replace: { status: 200, data: {} } },
    );
    await expect(client.amazonLogin(FAKE_AMAZON_ACCESS)).rejects.toMatchObject({
      code: "eero_error",
      message: /valid account identity/,
    });
    expect(secrets.current()).toBe(token);
    expect((await client.status()).signedIn).toBe(true);
  });

  it("signs out locally first, even when eero's logout fails", async () => {
    const changes: boolean[] = [];
    const { fake, client, secrets, token } = setup({ client: { onSessionChange: (s) => changes.push(s) } });
    fake.scenarios.fail(500, undefined, { path: "/logout" });
    await client.logout();
    expect(secrets.current()).toBeNull();
    expect((await client.status()).signedIn).toBe(false);
    expect(fake.log.at(-1)?.token).toBe(token);
    expect(changes).toEqual([false]);
    await client.logout();
    expect(fake.log.filter((e) => e.path === "/2.2/logout")).toHaveLength(1);
  });
});

describe("session refresh", () => {
  it("refreshes once on error.session.refresh, replays, and saves the new token", async () => {
    const { fake, client, secrets, token } = setup();
    fake.scenarios.sessionRefresh();
    const res = await echo(client);
    expect(res.query).toEqual({});
    const paths = fake.log.map((e) => `${e.method} ${e.path} ${e.status}`);
    expect(paths).toEqual(["GET /2.2/test/echo 401", "POST /2.2/login/refresh 200", "GET /2.2/test/echo 200"]);
    expect(fake.log[1]?.token).toBe(token);
    expect(fake.log[1]?.body).toBe('""');
    const fresh = fake.log[2]?.token;
    expect(fresh).not.toBe(token);
    expect(secrets.saves).toEqual([fresh]);
  });

  it("replays a write once after a refresh", async () => {
    const { fake, client } = setup();
    fake.scenarios.sessionRefresh();
    await write(client);
    expect(fake.log.filter((e) => e.path === "/2.2/test/write").map((e) => e.status)).toEqual([401, 200]);
  });

  it("gives not_signed_in and clears the session when the refresh fails", async () => {
    const changes: boolean[] = [];
    const { fake, client, secrets } = setup({ client: { onSessionChange: (s) => changes.push(s) } });
    fake.scenarios.sessionRefresh().refreshFails();
    await expect(echo(client)).rejects.toMatchObject({ code: "not_signed_in" });
    expect(secrets.current()).toBeNull();
    expect((await client.status()).signedIn).toBe(false);
    expect(changes).toEqual([false]);
    expect(fake.log.filter((e) => e.path === "/2.2/test/echo")).toHaveLength(1);
  });

  it("does not loop when the replay is refused again", async () => {
    const { fake, client } = setup();
    fake.scenarios.sessionRefresh(2);
    await expect(echo(client)).rejects.toMatchObject({ code: "not_signed_in" });
    expect(fake.log.filter((e) => e.path === "/2.2/login/refresh")).toHaveLength(1);
    expect(fake.log.filter((e) => e.path === "/2.2/test/echo")).toHaveLength(2);
  });

  it("shares one refresh between concurrent 401s", async () => {
    const { fake, client } = setup();
    fake.scenarios.sessionRefresh(4);
    await Promise.all([echo(client, 1), echo(client, 2), echo(client, 3), echo(client, 4)]);
    expect(fake.log.filter((e) => e.path === "/2.2/login/refresh")).toHaveLength(1);
    expect(fake.log.filter((e) => e.path === "/2.2/test/echo" && e.status === 200)).toHaveLength(4);
  });

  it("maps dead-session codes to not_signed_in and clears the store", async () => {
    for (const error of ["error.session.expired", "error.session.revoked"]) {
      const { fake, client, secrets } = setup();
      fake.scenarios.fail(401, error);
      await expect(echo(client)).rejects.toMatchObject({ code: "not_signed_in" });
      expect(secrets.current()).toBeNull();
      expect(fake.log.filter((e) => e.path === "/2.2/login/refresh")).toHaveLength(0);
    }
  });
});

describe("shared session store", () => {
  it("re-reads the SecretStore on a 401 and replays with a token another process saved, without a refresh", async () => {
    const { fake, client, secrets, token } = setup();
    await echo(client, 1);
    // The app signs in again (or rotates the session): the old token is gone, the store has the new one.
    const next = fake.signIn();
    fake.state.sessions.delete(token);
    await secrets.store.save(next);
    const res = await echo(client, 2);
    expect(res.query).toEqual({ n: "2" });
    expect(fake.log.map((e) => `${e.path} ${e.status}`)).toEqual(["/2.2/test/echo 200", "/2.2/test/echo 401", "/2.2/test/echo 200"]);
    expect(fake.log.map((e) => e.token)).toEqual([token, token, next]);
    expect((await client.status()).signedIn).toBe(true);
    expect(secrets.current()).toBe(next);
  });

  it("refreshes as before when the store holds the same token, and gives up after one re-read", async () => {
    const { fake, client, secrets } = setup();
    fake.scenarios.sessionRefresh().refreshFails();
    await expect(echo(client)).rejects.toMatchObject({ code: "not_signed_in" });
    expect(fake.log.map((e) => e.path)).toEqual(["/2.2/test/echo", "/2.2/login/refresh"]);
    expect(secrets.current()).toBeNull();
  });
});

describe("credential reads", () => {
  const backend = () => {
    const fake = createFakeEero();
    const secrets = memorySecrets(fake.signIn());
    const eero = createEeroBackend({ secrets: secrets.store, origin: fake.origin, fetch: fake.fetch, readShareMs: READ_SHARE_MS });
    const [net] = [...fake.state.networks.values()];
    if (!net) throw new Error("no fake network");
    return { fake, eero, net };
  };

  it("bypass the shared GET {net}: a password changed on eero shows on the next reveal", async () => {
    const { fake, eero, net } = backend();
    const reads = () => fake.log.filter((e) => e.method === "GET" && e.path === networkPath(net.id)).length;
    // Page reads share GET {net} (which carries the password) for READ_SHARE_MS.
    await eero.wifi.get(net.id);
    await eero.wifi.get(net.id);
    expect(reads()).toBe(1);
    // The first credential read takes get's own GET {net} (Show code costs no request), once.
    const before = await eero.wifi.credentials(net.id);
    expect(reads()).toBe(1);
    net.network.password = "changed-elsewhere-01";
    // Every later one bypasses the shared answer and reads eero afresh.
    const after = await eero.wifi.credentials(net.id);
    expect(reads()).toBe(2);
    expect(before.password).not.toBe("changed-elsewhere-01");
    expect(after.password).toBe("changed-elsewhere-01");
  });

  it("bypass the shared guest network read too", async () => {
    const { eero, net } = backend();
    const guest = net.network.guest_network;
    if (!guest) throw new Error("no fake guest network");
    await eero.guest.get(net.id);
    guest.password = "guest-changed-01";
    expect((await eero.guest.credentials(net.id)).password).toBe("guest-changed-01");
  });

  it("never take a finished shared answer, but join one in flight, and later reads share the fresh one", async () => {
    const { fake, client } = setup({ client: { readShareMs: READ_SHARE_MS } });
    const credential = () => client.request({ method: "GET", path: "/2.2/test/echo", query: { n: undefined }, share: false });
    await echo(client);
    await credential();
    expect(fake.log).toHaveLength(2);
    await echo(client);
    expect(fake.log).toHaveLength(2);
    await credential();
    expect(fake.log).toHaveLength(3);
    // A page load that reads and reveals at once still sends one request.
    fake.log.length = 0;
    await Promise.all([echo(client, 9), client.request({ method: "GET", path: "/2.2/test/echo", query: { n: 9 }, share: false })]);
    expect(fake.log).toHaveLength(1);
  });
});

describe("token rotation", () => {
  it("adopts a Set-Cookie s= token from a normal response and saves it", async () => {
    const { fake, client, secrets, token } = setup();
    fake.scenarios.rotateToken();
    await echo(client, 1);
    await echo(client, 2);
    const rotated = fake.log[1]?.token;
    expect(fake.log[0]?.token).toBe(token);
    expect(rotated).not.toBe(token);
    expect(rotated).toMatch(/^fake-session-/);
    expect(secrets.saves).toEqual([rotated]);
  });
});

describe("account-bound requests", () => {
  it("never replays a write with the replacement session saved by another process", async () => {
    const { fake, client, secrets, token } = setup();
    await withBoundEeroSession(async () => {
      await echo(client);
      const replacement = fake.signIn();
      await secrets.store.save(replacement);
      fake.scenarios.fail(401, "error.session.expired", { method: "PUT", path: "/2.2/test/write" });
      expect(await codeOf(write(client))).toBe("not_signed_in");
      expect(fake.log.filter((request) => request.method === "PUT")).toMatchObject([{ token, status: 401 }]);
      expect(secrets.current()).toBe(replacement);
    });
  });

  it("permits a provider rotation from an already checked session", async () => {
    const { fake, client, token } = setup();
    await withBoundEeroSession(async () => {
      await echo(client);
      fake.scenarios.rotateToken();
      await echo(client);
      await write(client);
    });
    expect(fake.log).toHaveLength(3);
    expect(fake.log[2]?.token).not.toBe(token);
  });
});

describe("rate limits", () => {
  useFakeTimers();

  it("retries a query after Retry-After", async () => {
    const { fake, client } = setup();
    fake.scenarios.rateLimit({ retryAfter: 2 });
    let done = false;
    const p = echo(client).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(done).toBe(false);
    expect(fake.log).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await p;
    expect(fake.log.map((e) => e.status)).toEqual([429, 200]);
  });

  it("accepts Retry-After as an HTTP date", async () => {
    const { fake, client } = setup();
    fake.scenarios.rateLimit({ retryAfter: new Date(Date.now() + 3_000).toUTCString() });
    const p = echo(client);
    await vi.advanceTimersByTimeAsync(3_100);
    await p;
    expect(fake.log.map((e) => e.status)).toEqual([429, 200]);
  });

  it("does not retry a write on 429", async () => {
    const { fake, client } = setup();
    fake.scenarios.rateLimit({ retryAfter: 5 });
    await expect(write(client)).rejects.toMatchObject({ code: "rate_limited", detail: { retryAfterSec: 5 } });
    expect(fake.log).toHaveLength(1);
  });

  it("fails fast with rate_limited when the wait is over 20 s", async () => {
    const { fake, client } = setup();
    fake.scenarios.rateLimit();
    await expect(echo(client)).rejects.toMatchObject({ code: "rate_limited", detail: { retryAfterSec: 30 } });
    await expect(echo(client)).rejects.toMatchObject({ code: "rate_limited" });
    expect(fake.log).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await echo(client);
    expect(fake.log).toHaveLength(2);
  });

  it("lets no more than 80 of 120 queued requests through per minute, 4 at a time", async () => {
    const { fake, client } = setup();
    fake.scenarios.delay(100, {});
    const all = Promise.all(Array.from({ length: 120 }, (_, i) => echo(client, i)));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(fake.log).toHaveLength(80);
    expect(fake.stats.maxInFlight).toBe(4);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await all;
    expect(fake.log).toHaveLength(120);
    expect(fake.stats.maxInFlight).toBe(4);
    const firstMinute = fake.log.filter((e) => e.at < (fake.log[0]?.at ?? 0) + 60_000);
    expect(firstMinute.length).toBeLessThanOrEqual(80);
  });

  it("serialises writes in order", async () => {
    const { fake, client } = setup();
    fake.scenarios.delay(500, { path: "/test/write" });
    const writes = Promise.all([write(client, { n: 1 }), write(client, { n: 2 }), write(client, { n: 3 })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.stats.inFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await writes;
    expect(fake.stats.maxInFlight).toBe(1);
    expect(fake.log.map((e) => JSON.parse(e.body).n)).toEqual([1, 2, 3]);
  });

  it("shares one budget between clients given the same limiter", async () => {
    const limiter = new RateLimiter({ perWindow: 2 });
    const a = setup({ client: { limiter } });
    const b = setup({ client: { limiter } });
    const p = Promise.all([echo(a.client, 1), echo(b.client, 2), echo(a.client, 3)]);
    await vi.advanceTimersByTimeAsync(10);
    expect(a.fake.log.length + b.fake.log.length).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    await p;
  });
});

describe("shared reads", () => {
  it("cancels a queued read without consuming a request budget slot", async () => {
    const limiter = new RateLimiter({ maxInFlight: 1, perWindow: 2 });
    const { fake, client } = setup({ client: { limiter } });
    const release = await limiter.acquire();
    const controller = new AbortController();
    const cancelled = client.request({ method: "GET", path: "/2.2/test/echo", signal: controller.signal });
    const outcome = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await outcome;
    release();
    await echo(client, 1);
    expect(fake.log).toHaveLength(1);
  });

  it("keeps shared fetches alive for other consumers and cancels the fetch after the last consumer leaves", async () => {
    const started: AbortSignal[] = [];
    const finish: Array<() => void> = [];
    const { client } = setup({
      client: {
        fetch: async (_input, init) => new Promise<Response>((resolve, reject) => {
          const signal = init!.signal!;
          started.push(signal);
          finish.push(() => resolve(Response.json({ data: { value: 1 } })));
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      },
    });
    const controller = new AbortController();
    const path = "/2.2/test/echo";
    const cancelled = client.request({ method: "GET", path, signal: controller.signal });
    const shared = client.request({ method: "GET", path });
    const cancelledOutcome = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(1);
    controller.abort();
    await cancelledOutcome;
    expect(started[0]?.aborted).toBe(false);
    finish[0]!();
    await expect(shared).resolves.toEqual({ value: 1 });

    const last = new AbortController();
    const abandoned = client.request({ method: "GET", path, signal: last.signal });
    const abandonedOutcome = expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(2);
    last.abort();
    await abandonedOutcome;
    expect(started[1]?.aborted).toBe(true);
  });

  useFakeTimers();
  const shared = () => setup({ client: { readShareMs: READ_SHARE_MS } });

  it("shares identical GETs while in flight and for READ_SHARE_MS after, each caller with its own copy", async () => {
    const { fake, client } = shared();
    const [a, b] = await Promise.all([echo(client), echo(client)]);
    expect(fake.log).toHaveLength(1);
    a.query.mutated = "yes";
    expect(b.query.mutated).toBeUndefined();
    expect((await echo(client)).query.mutated).toBeUndefined();
    expect(fake.log).toHaveLength(1);
    await echo(client, 2);
    expect(fake.log).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(READ_SHARE_MS);
    await echo(client);
    expect(fake.log).toHaveLength(3);
  });

  it("drops shared answers on a write, and never shares a failure", async () => {
    const { fake, client } = shared();
    await echo(client);
    await write(client);
    await echo(client);
    expect(fake.log.map((e) => `${e.method} ${e.path}`)).toEqual(["GET /2.2/test/echo", "PUT /2.2/test/write", "GET /2.2/test/echo"]);
    fake.scenarios.fail(403, "error.forbidden", { path: "/test/bare" });
    await expect(client.request({ method: "GET", path: "/2.2/test/bare" })).rejects.toMatchObject({ code: "eero_error" });
    await client.request({ method: "GET", path: "/2.2/test/bare" });
    expect(fake.log.filter((e) => e.path === "/2.2/test/bare").map((e) => e.status)).toEqual([403, 200]);
  });

  it("shares only while in flight when readShareMs is 0 (the default with an injected fetch)", async () => {
    const { fake, client } = setup();
    await Promise.all([echo(client), echo(client)]);
    await echo(client);
    expect(fake.log).toHaveLength(2);
  });

  it("drops shared answers when the session ends", async () => {
    const { fake, client } = shared();
    await echo(client);
    await client.logout();
    await expect(echo(client)).rejects.toMatchObject({ code: "not_signed_in" });
    expect(fake.log.filter((e) => e.path === "/2.2/test/echo")).toHaveLength(1);
  });
});

describe("errors", () => {
  useFakeTimers();

  it("maps 403, 404, error.eero.offline, version blocked and 5xx", async () => {
    const { fake, client } = setup();
    const cases: [number, string | undefined, string, RegExp][] = [
      [403, undefined, "eero_error", /role/],
      [404, undefined, "eero_error", /isn't available/],
      [400, "error.eero.offline", "eero_error", /offline/],
      [400, "error.eero.not.capable", "eero_error", /isn't available/],
      [400, "error.reservation.ip.invalid", "bad_params", /rejected/],
      [402, "error.premium.required", "eero_error", /eero Plus/],
      [400, "error.app.version.blocked", "eero_error", /User-Agent/],
      [503, "error.server", "eero_error", /503/],
    ];
    for (const [status, error, code, message] of cases) {
      fake.scenarios.fail(status, error);
      const err = await write(client).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BackendError);
      expect(err).toMatchObject({ code, detail: { status } });
      expect((err as BackendError).message).toMatch(message);
    }
  });

  it("retries a query on 5xx with 1 s and 4 s backoff, at most twice", async () => {
    const { fake, client } = setup();
    fake.scenarios.fail(502, undefined, { path: "/test/echo" }, 3);
    const p = codeOf(echo(client));
    await vi.advanceTimersByTimeAsync(999);
    expect(fake.log).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.log).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await p).toBe("eero_error");
    expect(fake.log).toHaveLength(3);
  });

  it("times out after 30 s as network_error and does not retry writes", async () => {
    const { fake, client } = setup();
    fake.scenarios.hang({ path: "/test/write" });
    const p = codeOf(write(client));
    await vi.advanceTimersByTimeAsync(29_999);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBe("network_error");
    expect(fake.log).toHaveLength(1);
  });

  it("retries a query that timed out", async () => {
    const { fake, client } = setup();
    fake.scenarios.hang({ path: "/test/echo" });
    const p = echo(client);
    await vi.advanceTimersByTimeAsync(31_000);
    await p;
    expect(fake.log).toHaveLength(2);
  });
});

describe("over real HTTP", () => {
  let fake: FakeEero;
  afterEach(async () => {
    await fake?.close();
  });

  it("signs in and reads through a socket on a random port", async () => {
    fake = createFakeEero({ routes: testRoutes });
    const origin = await fake.listen();
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const secrets = memorySecrets();
    const client = new EeroClient({ secrets: secrets.store, origin });
    await client.startLogin("alex@example.com");
    await client.verifyLogin("123456");
    fake.scenarios.rotateToken();
    expect((await echo(client)).query).toEqual({});
    expect(secrets.saves).toHaveLength(2);
    expect(fake.log.at(-1)?.headers.cookie).toMatch(/^s=fake-pending-/);
  });

  it("maps connection refused to network_error", async () => {
    fake = createFakeEero();
    const origin = await fake.listen();
    await fake.close();
    const client = new EeroClient({ secrets: memorySecrets("t").store, origin });
    expect(await codeOf(write(client))).toBe("network_error");
  });
});

describe("logs and errors never leak the session", () => {
  it("keeps the token and passwords out of every log entry and message", async () => {
    const { fake, client, logs, token } = setup({ signedIn: false });
    const messages: string[] = [];
    const collect = (p: Promise<unknown>) => p.catch((e: unknown) => messages.push(e instanceof Error ? e.message : String(e)));

    await client.startLogin("alex@example.com");
    await collect(client.verifyLogin("999999"));
    await client.verifyLogin("123456");
    const tokens = new Set([token, ...fake.log.map((e) => e.token).filter((t): t is string => !!t)]);
    fake.scenarios.sessionRefresh();
    await echo(client);
    fake.scenarios.rotateToken();
    await echo(client);
    await client.request({ method: "PUT", path: "/2.2/test/write", body: { password: "hunter2-secret" }, encoding: "form" });
    fake.scenarios.fail(400, "error.password.invalid");
    await collect(client.request({ method: "PUT", path: "/2.2/test/write", body: { password: "hunter2-secret" } }));
    fake.scenarios.fail(500, undefined);
    await collect(write(client));
    for (const e of fake.log) if (e.token) tokens.add(e.token);

    expect(logs.length).toBeGreaterThan(8);
    expect(messages.length).toBe(3);
    const text = JSON.stringify(logs) + JSON.stringify(messages) + JSON.stringify(await client.status());
    for (const t of tokens) expect(text).not.toContain(t);
    expect(text).not.toContain("hunter2");
    expect(text).not.toMatch(/cookie|s=/i);
  });
});

describe("eero backend", () => {
  it("gives every area the shared client", () => {
    const fake = createFakeEero();
    const backend = createEeroBackend({ secrets: memorySecrets().store, origin: fake.origin, fetch: fake.fetch });
    expect(backend.kind).toBe("eero");
  });

  it("reads authorized membership from the account only and skips unsafe or expired refs", async () => {
    const fake = createFakeEero({
      routes: [{
        method: "GET",
        path: "/account",
        handle: () => ok({ log_id: "synthetic-account", networks: { data: [
          { url: "/2.2/networks/good", name: "Studio" },
          { url: "/2.2/networks/missing-name", name: 9, nickname_label: {} },
          { url: "https://invalid.test/2.2/networks/foreign", name: "Foreign" },
          { url: "/2.2/networks/%", name: "Malformed" },
          { url: "/2.2/networks/expired", access_expires_on: "2000-01-01T00:00:00Z" },
        ] } }),
      }],
    });
    const backend = createEeroBackend({ secrets: memorySecrets(fake.signIn()).store, origin: fake.origin, fetch: fake.fetch });
    const signal = new AbortController().signal;
    const ops = backend.siteOperations!;
    await expect(ops.membership(signal)).resolves.toEqual({
      accountId: "synthetic-account", sites: [{ id: "good", name: "Studio" }, { id: "missing-name", name: "missing-name" }],
    });
    await expect(ops.read("foreign", signal)).rejects.toMatchObject({ code: "access_denied" });
    expect(fake.log.map((entry) => entry.path)).toEqual(["/2.2/account"]);
  });
});

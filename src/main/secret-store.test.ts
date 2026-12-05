/**
 * Host tests (docs/testing.md#host-tests): the safeStorage SecretStore with a
 * fake safeStorage whose backend can be switched, and the window.mesh bridge
 * (src/main/ipc.ts) driven end to end through a fake IPC pair that records
 * every payload crossing it, to prove the token never does.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type AuthState, composeBackend, type SecretStore } from "../core/backend";
import { createEngine } from "../core/engine";
import { BackendError } from "../core/errors";
import type { HostEvent } from "../core/model";
import { defineCommand } from "../core/spec";
import { IPC } from "../shared/types";
import { inspecting } from "../core/eero/inspect";
import { checkSaveRequest, createMeshBridge, type IpcMainLike, type IpcRendererLike, caughtKey, type KeyInput, registerIpc, SAVE_MAX_CHARS, type SaveFileHost, type SenderEvent } from "./ipc";
import { configPaths, resolveConfigDir } from "./paths";
import { createSecretStore, keychainName, type SafeStorageLike, storageKind } from "./secret-store";

const TOKEN = "s-token-0123456789abcdef-SECRET";

type FakeBackend = "keychain" | "gnome_libsecret" | "kwallet6" | "basic_text" | "unknown" | "unavailable";

const xor = (buf: Uint8Array) => Buffer.from(buf.map((b) => b ^ 0x5a));

/**
 * What the deprecated sync `safeStorage.encryptString` wrote: sessions saved
 * by builds before the async move look like this ("ENC1"). Kept only as test
 * data; the store never calls a sync API.
 */
const syncEncrypt = (plain: string) => Buffer.concat([Buffer.from("ENC1"), xor(Buffer.from(plain, "utf8"))]);

/**
 * A stand-in for Electron's async safeStorage. "Encryption" is reversible but
 * never plaintext. It writes "ENC2" and, like Electron, still decrypts what
 * the sync API wrote; `rotate` makes it report `shouldReEncrypt` for those.
 */
function fakeSafeStorage(initial: FakeBackend) {
  let backend = initial;
  const calls = { encrypt: 0 };
  const fake: SafeStorageLike & { use(b: FakeBackend): void; rotate: boolean; failEncrypt: boolean; calls: typeof calls } = {
    use: (b) => {
      backend = b;
    },
    rotate: false,
    failEncrypt: false,
    calls,
    isAsyncEncryptionAvailable: async () => backend !== "unavailable",
    getSelectedStorageBackend: () => (backend === "keychain" || backend === "unavailable" ? "unknown" : backend),
    encryptStringAsync: async (plain) => {
      calls.encrypt++;
      if (backend === "unavailable" || fake.failEncrypt) throw new Error("Encryption is not available.");
      return Buffer.concat([Buffer.from("ENC2"), xor(Buffer.from(plain, "utf8"))]);
    },
    decryptStringAsync: async (buf) => {
      const tag = buf.subarray(0, 4).toString();
      if (tag !== "ENC1" && tag !== "ENC2") throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
      return { result: xor(buf.subarray(4)).toString("utf8"), shouldReEncrypt: tag === "ENC1" && fake.rotate };
    },
  };
  return fake;
}

/** "keychain" means a platform with a real OS store and no Linux backend check. */
const platformFor = (b: FakeBackend): NodeJS.Platform => (b === "keychain" ? "darwin" : "linux");

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "eero-network-app-host-test-"));
  file = path.join(dir, "config", "session.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function store(b: FakeBackend) {
  const safe = fakeSafeStorage(b);
  return { safe, secrets: createSecretStore({ file, safeStorage: safe, platform: platformFor(b) }) };
}

const writeRaw = (body: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
};

const encryptedB64 = (token: string) => Buffer.concat([Buffer.from("ENC2"), xor(Buffer.from(token, "utf8"))]).toString("base64");
const syncB64 = (token: string) => syncEncrypt(token).toString("base64");

describe("SecretStore with a keychain", () => {
  it.each(["keychain", "gnome_libsecret", "kwallet6"] as const)("%s: saves encrypted, owner-only, and loads it back", async (b) => {
    const { secrets } = store(b);
    expect(await secrets.storage()).toBe("keychain");
    expect(await secrets.save(TOKEN)).toBe("keychain");

    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(TOKEN);
    expect(JSON.parse(raw)).toEqual({ v: 2, token: encryptedB64(TOKEN) });
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["session.json"]);

    expect(await secrets.load()).toBe(TOKEN);
  });

  it("writes atomically, fixing a leftover temp file's loose mode", async () => {
    const { secrets } = store("keychain");
    const tmp = `${file}.${process.pid}.tmp`;
    writeRaw("half-written");
    fs.writeFileSync(tmp, "stale", { mode: 0o644 });
    await secrets.save(TOKEN);
    expect(fs.existsSync(tmp)).toBe(false);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await secrets.load()).toBe(TOKEN);
  });

  it("reads an encrypted v1 file and rewrites it as v2", async () => {
    const { secrets } = store("keychain");
    writeRaw({ v: 1, encrypted: true, token: encryptedB64(TOKEN) });
    expect(await secrets.load()).toBe(TOKEN);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ v: 2, token: encryptedB64(TOKEN) });
  });

  it("loads a session written by the sync API and leaves it when no re-encrypt is asked", async () => {
    const { secrets } = store("gnome_libsecret");
    writeRaw({ v: 2, token: syncB64(TOKEN) });
    expect(await secrets.load()).toBe(TOKEN);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ v: 2, token: syncB64(TOKEN) });
  });

  it("rewrites a sync-API session with the async key when shouldReEncrypt is true", async () => {
    const { secrets, safe } = store("keychain");
    safe.rotate = true;
    writeRaw({ v: 2, token: syncB64(TOKEN) });
    expect(await secrets.load()).toBe(TOKEN);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(TOKEN);
    expect(JSON.parse(raw)).toEqual({ v: 2, token: encryptedB64(TOKEN) });
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // Once rewritten, a second load asks for nothing more.
    expect(await secrets.load()).toBe(TOKEN);
  });

  it("still returns the token when the re-encrypt write fails, keeping the old file", async () => {
    const { secrets, safe } = store("keychain");
    safe.rotate = true;
    safe.failEncrypt = true;
    writeRaw({ v: 2, token: syncB64(TOKEN) });
    expect(await secrets.load()).toBe(TOKEN);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ v: 2, token: syncB64(TOKEN) });
  });

  it("returns null with no file", async () => {
    expect(await store("keychain").secrets.load()).toBeNull();
  });

  it("names the keychain per OS", () => {
    expect(keychainName(fakeSafeStorage("keychain"), "darwin")).toBe("macOS Keychain");
    expect(keychainName(fakeSafeStorage("keychain"), "win32")).toBe("Windows DPAPI");
    expect(keychainName(fakeSafeStorage("gnome_libsecret"), "linux")).toBe("GNOME Keyring");
    expect(keychainName(fakeSafeStorage("kwallet6"), "linux")).toBe("KWallet");
    expect(keychainName(fakeSafeStorage("basic_text"), "linux")).toBeNull();
  });
});

describe.each(["basic_text", "unknown", "unavailable"] as const)("SecretStore without a real keychain (%s)", (b) => {
  it("reports memory and writes nothing", async () => {
    const { secrets, safe } = store(b);
    expect(await storageKind(safe, "linux")).toBe("memory");
    expect(await secrets.storage()).toBe("memory");
    expect(await secrets.save(TOKEN)).toBe("memory");
    expect(fs.existsSync(file)).toBe(false);
    expect(safe.calls.encrypt).toBe(0);
  });

  it("deletes an existing session file on save and on load", async () => {
    const { secrets } = store(b);
    writeRaw({ v: 2, token: encryptedB64(TOKEN) });
    expect(await secrets.load()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);

    writeRaw({ v: 2, token: encryptedB64(TOKEN) });
    await secrets.save(TOKEN);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("SecretStore when async encryption is unavailable", () => {
  it.each(["darwin", "win32", "linux"] as const)("%s: never encrypts or writes, and drops a sync-API file", async (platform) => {
    const safe = fakeSafeStorage("unavailable");
    const secrets = createSecretStore({ file, safeStorage: safe, platform });
    expect(await secrets.storage()).toBe("memory");
    expect(await secrets.save(TOKEN)).toBe("memory");
    expect(fs.existsSync(file)).toBe(false);
    writeRaw({ v: 2, token: syncB64(TOKEN) });
    expect(await secrets.load()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    expect(safe.calls.encrypt).toBe(0);
  });

  it("treats a rejected availability check as memory", async () => {
    const safe = fakeSafeStorage("keychain");
    safe.isAsyncEncryptionAvailable = () => Promise.reject(new Error("no keychain"));
    const secrets = createSecretStore({ file, safeStorage: safe, platform: "darwin" });
    expect(await secrets.save(TOKEN)).toBe("memory");
    expect(fs.existsSync(file)).toBe(false);
    expect(safe.calls.encrypt).toBe(0);
  });
});

describe("SecretStore drops files it cannot trust", () => {
  it.each([
    ["v1 plaintext", { v: 1, encrypted: false, token: TOKEN }],
    ["v1 with no flag", { v: 1, token: TOKEN }],
    ["unversioned plaintext", { token: TOKEN }],
    ["not JSON", `s=${TOKEN}`],
    ["no token", { v: 2 }],
    ["undecryptable", { v: 2, token: Buffer.from("garbage").toString("base64") }],
  ])("%s: deleted on load", async (_name, body) => {
    const { secrets } = store("keychain");
    writeRaw(body);
    expect(await secrets.load()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a file saved while a keychain existed is deleted once it is gone", async () => {
    const { secrets, safe } = store("gnome_libsecret");
    await secrets.save(TOKEN);
    safe.use("basic_text");
    expect(await secrets.load()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("sign-out", () => {
  it("clear deletes the file and is safe to repeat", async () => {
    const { secrets } = store("keychain");
    await secrets.save(TOKEN);
    await secrets.clear();
    expect(fs.existsSync(file)).toBe(false);
    await expect(secrets.clear()).resolves.toBeUndefined();
    expect(await secrets.load()).toBeNull();
  });

  it("the file is gone even when the eero logout call fails", async () => {
    const { secrets } = store("keychain");
    await secrets.save(TOKEN);
    // The shape auth.logout follows (security.md): clear locally first, then tell eero.
    const backend = composeBackend("eero", {
      auth: {
        status: async () => ({ signedIn: true, pending: false, login: null, storage: "keychain" }),
        start: async () => {},
        verify: async () => {},
        resend: async () => {},
        amazonLogin: async () => {},
        logout: async () => {
          await secrets.clear();
          throw new BackendError("network_error", "Could not reach eero.");
        },
      },
    });
    const engine = createEngine({
      backend,
      commands: [
        defineCommand({ id: "auth.logout", label: "Sign out", params: z.object({}), effect: "write", scope: "app", run: (ctx) => ctx.backend.auth.logout() }),
      ],
    });
    const res = await engine.execute("auth.logout");
    expect(res.ok).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("paths", () => {
  it("uses a lowercase eero-network-app dir under appData unless overridden", () => {
    const appData = path.join(dir, "AppData");
    expect(resolveConfigDir({ appData, userDataSwitch: "", env: {} })).toBe(path.join(appData, "eero-network-app"));
    expect(resolveConfigDir({ appData, userDataSwitch: path.join(dir, "x"), env: {} })).toBe(path.join(dir, "x"));
    expect(resolveConfigDir({ appData, userDataSwitch: "", env: { MESH_UI_USER_DATA_DIR: path.join(dir, "y") } })).toBe(path.join(dir, "y"));
    const p = configPaths(path.join(dir, "c"));
    expect(p.session).toBe(path.join(dir, "c", "session.json"));
    expect(p.settings).toBe(path.join(dir, "c", "settings.json"));
    expect(p.cliSessionData).toBe(path.join(dir, "c", "cli"));
  });

  it("keeps the upstream default profile and its subdirectories isolated from legacy overrides", () => {
    const appData = path.join(dir, "AppData");
    const profile = path.join(appData, "eero-network-app");
    const upstream = path.join(appData, "mesh-ui");
    expect(resolveConfigDir({ appData, userDataSwitch: upstream, env: {} })).toBe(profile);
    expect(resolveConfigDir({ appData, userDataSwitch: "", env: { MESH_UI_USER_DATA_DIR: path.join(upstream, "cli") } })).toBe(profile);
    expect(resolveConfigDir({ appData, userDataSwitch: path.join(appData, "Mesh-UI"), env: {} })).toBe(profile);
    const sibling = path.join(appData, "mesh-ui-test");
    expect(resolveConfigDir({ appData, userDataSwitch: sibling, env: {} })).toBe(sibling);
  });
});

// ---------------------------------------------------------------------------
// The bridge

const APP_URL = "file:///app/renderer/index.html";

/** Connects registerIpc to createMeshBridge, cloning and recording every payload like Electron does. */
function fakeIpc() {
  const payloads: unknown[] = [];
  const handlers = new Map<string, (e: { senderFrame: { url: string } }, ...a: unknown[]) => unknown>();
  const listeners = new Map<string, (e: { senderFrame: { url: string } }, ...a: unknown[]) => void>();
  const rendererListeners = new Map<string, Set<(e: unknown, ...a: unknown[]) => void>>();
  let senderUrl = APP_URL;
  const record = <T>(v: T): T => {
    const copy = structuredClone(v);
    payloads.push(copy);
    return copy;
  };

  const main: IpcMainLike = {
    handle: (c, fn) => void handlers.set(c, fn as never),
    on: (c, fn) => void listeners.set(c, fn as never),
    removeHandler: (c) => void handlers.delete(c),
    removeAllListeners: (c) => void listeners.delete(c),
  };
  const renderer: IpcRendererLike = {
    invoke: async (c, ...args) => {
      const fn = handlers.get(c);
      if (!fn) throw new Error(`No handler registered for '${c}'`);
      return record(await fn({ senderFrame: { url: senderUrl } }, ...record(args)));
    },
    send: (c, ...args) => listeners.get(c)?.({ senderFrame: { url: senderUrl } }, ...record(args)),
    on: (c, fn) => {
      const set = rendererListeners.get(c) ?? new Set();
      set.add(fn);
      rendererListeners.set(c, set);
    },
    removeListener: (c, fn) => rendererListeners.get(c)?.delete(fn),
  };
  const broadcast = (c: string, event: HostEvent) => {
    for (const fn of rendererListeners.get(c) ?? []) fn({}, record(event));
  };
  return { main, renderer, broadcast, payloads, handlers, setSender: (u: string) => (senderUrl = u) };
}

let counted = 0;

async function bridgeSetup() {
  counted = 0;
  const { secrets } = store("keychain");
  await secrets.save(TOKEN);
  const auth: AuthState = { signedIn: true, pending: false, login: "al***@example.com", storage: "keychain" };
  // A backend that holds the token the way the eero backend does.
  const holder = (s: SecretStore) => ({ token: () => s.load() });
  const vault = holder(secrets);
  const backend = composeBackend("eero", {
    auth: {
      status: async () => auth,
      start: async () => {},
      verify: async () => {},
      resend: async () => {},
      amazonLogin: async () => {},
      logout: async () => secrets.clear(),
    },
  });
  const engine = createEngine({
    backend,
    host: { configDir: dir, keychainName: "macOS Keychain" },
    commands: [
      defineCommand({ id: "app.info", label: "App info", params: z.object({}), effect: "query", scope: "app", run: async (ctx) => ({ host: ctx.host, auth: await ctx.backend.auth.status() }) }),
      defineCommand({
        id: "test.leak",
        label: "Leaky failure",
        params: z.object({}),
        effect: "query",
        scope: "app",
        run: async () => {
          throw new Error(`request failed with Cookie: s=${await vault.token()}`);
        },
      }),
      defineCommand({ id: "test.count", label: "Count", params: z.object({}), effect: "query", scope: "app", topic: "diagnostics", run: async () => ++counted }),
      defineCommand({ id: "test.reboot", label: "Reboot", params: z.object({}), effect: "disruptive", scope: "app", run: async () => ({ done: true }) }),
      defineCommand({
        id: "test.select",
        label: "Select",
        params: z.object({}),
        effect: "write",
        scope: "app",
        run: async (ctx) => {
          ctx.emit({ type: "session.changed", state: "signed_out", storage: "keychain" });
          ctx.emit({ type: "network.selected", networkId: "n1" });
          return null;
        },
      }),
    ],
  });
  const ipc = fakeIpc();
  const titlebar: unknown[] = [];
  const unregister = registerIpc(ipc.main, {
    engine,
    isAppUrl: (u) => u.startsWith("file:///app/renderer/"),
    broadcast: ipc.broadcast,
    setTitlebarColors: (c) => titlebar.push(c),
  });
  const mesh = createMeshBridge(ipc.renderer, "linux");
  return { mesh, ipc, titlebar, unregister };
}

describe("window.mesh bridge", () => {
  it("exposes execute, commands, on and setTitlebarColors over the mesh: channels", async () => {
    const { mesh, ipc } = await bridgeSetup();
    expect(mesh.platform).toBe("linux");
    expect([...ipc.handlers.keys()].sort()).toEqual([IPC.commands, IPC.devtoolsCapture, IPC.execute, IPC.themeDownload, IPC.themeSearch].sort());

    const info = await mesh.execute<{ host: { configDir: string } }>("app.info");
    expect(info.ok && info.result.host.configDir).toBe(dir);

    const list = await mesh.commands();
    expect(list.map((c) => c.id)).toEqual(["app.info", "test.leak", "test.count", "test.reboot", "test.select"]);
  });

  it("answers theme search without a host, and refuses other senders", async () => {
    const { mesh, ipc } = await bridgeSetup();
    expect(await mesh.searchThemes("x", "rating")).toEqual({ ok: false, message: "Theme search is not available here." });
    const handler = ipc.handlers.get(IPC.themeDownload);
    expect(await handler?.({ senderFrame: { url: "https://evil.example/" } }, "a.b")).toMatchObject({ ok: false, message: expect.stringMatching(/refused/) });
  });

  it("carries { fresh: true } to the engine so a query skips its cache, and nothing else", async () => {
    const { mesh, ipc } = await bridgeSetup();
    expect(await mesh.execute("test.count")).toEqual({ ok: true, result: 1 });
    expect(await mesh.execute("test.count")).toEqual({ ok: true, result: 1 });
    expect(await mesh.execute("test.count", {}, { fresh: true })).toEqual({ ok: true, result: 2 });
    expect(await mesh.execute("test.count")).toEqual({ ok: true, result: 2 });
    // A crafted options object reaches main only as a strict boolean.
    const handler = ipc.handlers.get(IPC.execute);
    expect(await handler?.({ senderFrame: { url: APP_URL } }, "test.count", {}, { fresh: "yes", extra: 1 })).toEqual({ ok: true, result: 2 });
  });

  it("delivers keys main caught to onCaughtKey listeners until unsubscribed, ignoring anything but text", async () => {
    const { mesh, ipc } = await bridgeSetup();
    const got: string[] = [];
    const off = mesh.onCaughtKey((combo) => got.push(combo));
    ipc.broadcast(IPC.caughtKey, "F5" as never);
    ipc.broadcast(IPC.caughtKey, { not: "text" } as never);
    expect(got).toEqual(["F5"]);
    off();
    ipc.broadcast(IPC.caughtKey, "F5" as never);
    expect(got).toEqual(["F5"]);
  });

  it("returns engine envelopes: unknown_command, needs_confirm, then ok with confirm", async () => {
    const { mesh } = await bridgeSetup();
    expect(await mesh.execute("nope.nope")).toMatchObject({ ok: false, error: { code: "unknown_command" } });
    expect(await mesh.execute("test.reboot")).toMatchObject({ ok: false, error: { code: "needs_confirm" } });
    expect(await mesh.execute("test.reboot", { confirm: true })).toEqual({ ok: true, result: { done: true } });
    expect(await mesh.execute("app.info", { extra: 1 })).toMatchObject({ ok: false, error: { code: "bad_params" } });
  });

  it("forwards host events to on() listeners until unsubscribed", async () => {
    const { mesh } = await bridgeSetup();
    const seen: HostEvent[] = [];
    const off = mesh.on((e) => seen.push(e));
    await mesh.execute("test.select");
    expect(seen).toEqual([
      { type: "session.changed", state: "signed_out", storage: "keychain" },
      { type: "network.selected", networkId: "n1" },
    ]);
    off();
    await mesh.execute("test.select");
    expect(seen).toHaveLength(2);
  });

  it("never carries the token: results, errors, listings and events", async () => {
    const { mesh, ipc } = await bridgeSetup();
    mesh.on(() => {});
    await mesh.commands();
    await mesh.execute("app.info");
    const leak = await mesh.execute("test.leak");
    expect(leak).toMatchObject({ ok: false, error: { code: "eero_error" } });
    await mesh.execute("test.reboot", { confirm: true });
    await mesh.execute("test.select");
    mesh.setTitlebarColors({ color: "#000000", symbolColor: "#ffffff" });

    expect(ipc.payloads.length).toBeGreaterThan(8);
    const wire = JSON.stringify(ipc.payloads);
    expect(wire).not.toContain(TOKEN);
    expect(wire).not.toContain("s=");
  });

  it("refuses requests from pages that are not the app", async () => {
    const { mesh, ipc, titlebar } = await bridgeSetup();
    ipc.setSender("https://evil.example/");
    expect(await mesh.execute("app.info")).toMatchObject({ ok: false, error: { code: "network_error" } });
    expect(await mesh.commands()).toEqual([]);
    mesh.setTitlebarColors({ color: "#000000", symbolColor: "#ffffff" });
    expect(titlebar).toEqual([]);
  });

  it("passes only well-formed titlebar colours", async () => {
    const { mesh, titlebar } = await bridgeSetup();
    mesh.setTitlebarColors({ color: "#111111", symbolColor: "#eeeeee" });
    mesh.setTitlebarColors({ color: 5, symbolColor: "#eeeeee" } as never);
    expect(titlebar).toEqual([{ color: "#111111", symbolColor: "#eeeeee" }]);
  });

  it("turns a lost IPC connection into network_error instead of throwing", async () => {
    const { mesh, unregister } = await bridgeSetup();
    unregister();
    expect(await mesh.execute("app.info")).toMatchObject({ ok: false, error: { code: "network_error" } });
    expect(await mesh.commands()).toEqual([]);
  });
});

describe("caughtKey", () => {
  const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ type: "keyDown", key: k, control: false, meta: false, alt: false, shift: false, ...mods });
  it("catches Ctrl+R on Windows and Linux, Cmd+R on macOS, and a bare F5 everywhere, as shortcut text", () => {
    for (const p of ["linux", "win32"]) {
      expect(caughtKey(key("r", { control: true }), p)).toBe("ctrl+KeyR");
      expect(caughtKey(key("R", { control: true }), p)).toBe("ctrl+KeyR");
      expect(caughtKey(key("r", { meta: true }), p)).toBeNull();
    }
    expect(caughtKey(key("r", { meta: true }), "darwin")).toBe("meta+KeyR");
    expect(caughtKey(key("r", { control: true }), "darwin")).toBeNull();
    for (const p of ["linux", "win32", "darwin"]) expect(caughtKey(key("F5"), p)).toBe("F5");
  });
  it("leaves force reload, other keys and key-up alone", () => {
    expect(caughtKey(key("r", { control: true, shift: true }), "linux")).toBeNull();
    expect(caughtKey(key("r", { control: true, alt: true }), "linux")).toBeNull();
    expect(caughtKey(key("F5", { control: true }), "linux")).toBeNull();
    expect(caughtKey(key("r"), "linux")).toBeNull();
    expect(caughtKey({ ...key("F5"), type: "keyUp" }, "linux")).toBeNull();
  });
});


describe("dev tools capture channel", () => {
  /** registerIpc with only the dev tools channels exercised: handlers, and a sender that collects records. */
  async function devtoolsSetup(available: boolean) {
    const handlers = new Map<string, (e: SenderEvent, ...a: unknown[]) => unknown>();
    const listeners = new Map<string, (e: SenderEvent, ...a: unknown[]) => void>();
    const main: IpcMainLike = {
      handle: (c, fn) => void handlers.set(c, fn),
      on: (c, fn) => void listeners.set(c, fn),
      removeHandler: (c) => void handlers.delete(c),
      removeAllListeners: (c) => void listeners.delete(c),
    };
    const sent: unknown[] = [];
    let opened = 0;
    const engine = createEngine({ backend: composeBackend("eero", {}), host: { configDir: dir, keychainName: null } });
    const off = registerIpc(main, {
      engine,
      isAppUrl: (u) => u === APP_URL,
      broadcast: () => {},
      setTitlebarColors: () => {},
      devtools: { available, openElectron: () => void opened++ },
    });
    const event = (url = APP_URL): SenderEvent => ({ senderFrame: { url }, sender: { send: (_c, r) => void sent.push(r) } });
    const capture = (on: boolean, url?: string) => handlers.get(IPC.devtoolsCapture)?.(event(url), on);
    return { capture, sent, off, open: (url?: string) => listeners.get(IPC.devtoolsOpen)?.(event(url)), opened: () => opened };
  }

  it("records only between capture(true) and capture(false), and only for the app window", async () => {
    const d = await devtoolsSetup(true);
    expect(inspecting()).toBe(false);
    expect(await d.capture(true, "https://evil.example/")).toEqual({ available: false });
    expect(inspecting()).toBe(false);
    expect(await d.capture(true)).toEqual({ available: true });
    expect(inspecting()).toBe(true);
    expect(await d.capture(false)).toEqual({ available: true });
    expect(inspecting()).toBe(false);
    await d.capture(true);
    d.off();
    expect(inspecting()).toBe(false);
  });

  it("never records in demo mode, and opens Electron's tools only for the app window", async () => {
    const d = await devtoolsSetup(false);
    expect(await d.capture(true)).toEqual({ available: false });
    expect(inspecting()).toBe(false);
    d.open("https://evil.example/");
    d.open();
    expect(d.opened()).toBe(1);
    d.off();
  });
});

describe("window.mesh.saveFile", () => {
  /** A bridge with a save host that records what main was asked, standing in for the native dialog. */
  function saveSetup(choice: string | null = "/home/al/Downloads/picked.csv") {
    const ipc = fakeIpc();
    const asked: Array<{ name: string; ext: string }> = [];
    const written: Array<{ path: string; text: string }> = [];
    const host: SaveFileHost = {
      choosePath: async (name, ext) => {
        asked.push({ name, ext });
        return choice;
      },
      write: async (p, text) => void written.push({ path: p, text }),
    };
    registerIpc(ipc.main, {
      engine: createEngine({ backend: composeBackend("demo", {}), host: { configDir: dir, keychainName: null }, commands: [] }),
      isAppUrl: (u) => u.startsWith("file:///app/renderer/"),
      broadcast: () => {},
      setTitlebarColors: () => {},
      saveFile: host,
    });
    return { ipc, asked, written, mesh: createMeshBridge(ipc.renderer, "linux") };
  }

  it("saves text where the user chose and returns only the file name, never the path", async () => {
    const { mesh, asked, written, ipc } = saveSetup();
    const r = await mesh.saveFile("speed-tests-2026-11-13.csv", "at,down\n1,2\n");
    expect(r).toEqual({ status: "saved", name: "picked.csv" });
    expect(asked).toEqual([{ name: "speed-tests-2026-11-13.csv", ext: "csv" }]);
    expect(written).toEqual([{ path: "/home/al/Downloads/picked.csv", text: "at,down\n1,2\n" }]);
    expect(JSON.stringify(ipc.payloads)).not.toContain("/home/al");
  });

  it("reports a canceled dialog and writes nothing", async () => {
    const { mesh, written } = saveSetup(null);
    expect(await mesh.saveFile("a.csv", "x")).toEqual({ status: "canceled" });
    expect(written).toEqual([]);
  });

  it("refuses non-text in the preload and again in main, before any dialog", async () => {
    const { mesh, ipc, asked } = saveSetup();
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await mesh.saveFile("a.csv", bytes as unknown as string)).toMatchObject({ status: "failed" });
    // A renderer that skips the preload check reaches main, which refuses too.
    for (const text of [bytes, { a: 1 }, 42, null]) {
      expect(await ipc.renderer.invoke(IPC.saveFile, "a.csv", text)).toMatchObject({ status: "failed", message: "Only text can be saved." });
    }
    expect(await ipc.renderer.invoke(IPC.saveFile, "a.csv", "x".repeat(SAVE_MAX_CHARS + 1))).toMatchObject({ status: "failed" });
    expect(asked).toEqual([]);
  });

  it("refuses requests from pages that are not the app", async () => {
    const { mesh, ipc, asked } = saveSetup();
    ipc.setSender("https://evil.example/");
    expect(await mesh.saveFile("a.csv", "x")).toMatchObject({ status: "failed" });
    expect(asked).toEqual([]);
  });

  it("suggests only a bare file name with a text extension", () => {
    expect(checkSaveRequest("../../etc/passwd.csv", "x")).toEqual({ name: "passwd.csv", ext: "csv" });
    expect(checkSaveRequest("C:\\Windows\\evil.JSON", "x")).toEqual({ name: "evil.JSON", ext: "json" });
    expect(checkSaveRequest('re<po>rt:"1".txt', "x")).toEqual({ name: "report1.txt", ext: "txt" });
    for (const name of ["run.sh", "app.exe", "page.html", "noext", ".bashrc", "", "dir/", 7, "x.constructor", "x.__proto__", "x.toString"]) {
      expect(checkSaveRequest(name, "x")).toHaveProperty("refused");
    }
  });
});

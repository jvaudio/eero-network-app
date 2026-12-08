/**
 * The Electron host. It builds the engine (src/core) with a backend and the
 * `safeStorage` SecretStore, exposes it to the window over src/main/ipc.ts,
 * and keeps every web contents locked down. With `--cli` it creates no
 * window and hands the argv after the flag to `cliMain` with the Electron
 * CLI host, which builds the same engines (docs/architecture/cli.md#how-the-cli-runs).
 * A CLI host never shows a dialog: error boxes and uncaught errors print to
 * stderr and exit non-zero (`guardCliHost`).
 *
 * Backends:
 * - live: the eero backend against api-user.e2ro.com.
 * - demo: `MESH_UI_DEMO=1` or `--demo`, in-memory fixtures, no secrets.
 * - fake (dev builds only): `MESH_UI_FAKE=1` points the eero backend at the
 *   local fake eero server (`MESH_UI_FAKE_ORIGIN`, or one started here from
 *   test/fake-eero) with a throwaway config dir. Release builds drop this
 *   code. The CLI's `--fake` needs an unpackaged build and a loopback
 *   `MESH_UI_FAKE_ORIGIN`, and never uses the saved session.
 *
 * `MESH_UI_HEADLESS=1` (scripts/ui-shot.mjs) renders the window offscreen and
 * never shows it, so agents can drive and screenshot the UI without a window
 * on the desktop. It also drops the native window-controls overlay, which
 * crashes Electron under `--ozone-platform=headless`. Inert unless set.
 * Headless runs may also set `MESH_UI_SAVE_DIR`: `window.mesh.saveFile` then
 * writes there under the suggested name instead of showing the save dialog,
 * so `ui:shot` can prove an export writes a file. Ignored with a window.
 * Headless runs never show desktop alerts (`mesh:notify` is not registered)
 * and never create a tray icon.
 *
 * Keep running in the tray (`runInTray`, src/main/tray.ts): with it on,
 * closing the window hides it to the system tray and a second launch shows
 * the running copy. One desktop instance per config owns its local timers.
 */

import { execFile, spawn as spawnProcess } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, nativeImage, nativeTheme, powerMonitor, safeStorage, screen, session, shell, Tray } from "electron";
import { version as appVersion } from "../../package.json";
import type { Backend, SecretStore } from "../core/backend";
import { createDemoBackend, DEMO_SETTINGS } from "../core/demo";
import { createOperationsConfigStore } from "../core/ops/config-store";
import { loadOperationsDestinations } from "../core/ops/destination-config";
import { permissionFor } from "../core/spec";
import { createEeroBackend } from "../core/eero/backend";
import { fileRequestLog, requestLogPath } from "../core/eero/requestLog";
import { setInspector } from "../core/eero/inspect";
import { createEngine, type Engine, fileSettings, memorySettings } from "../core/engine";
import type { AppSettings } from "../core/model";
import type { TimerState } from "../core/commands/timer";
import { TimerService } from "../core/timers/service";
import { selectWakeInterface, wakeSubnet, type WakeTransport } from "../core/wake";
import type { HostActions, SettingsStore, Surface } from "../core/spec";
import { type CliHost, cliMain, nodeHost } from "../cli";
import { IPC } from "../shared/types";
import { caughtKey, registerIpc, SAVE_EXTS, type SaveFileHost } from "./ipc";
import { createOpenVsx } from "./open-vsx";
import { startAppMonitoring } from "./monitoring";
import { createDesktopWanTransport } from "./wanTransport";
import type { NotifyHost } from "./notify";
import { cliExitDelay, guardCliHost } from "./cli-host";
import { isAmazonSignInContents } from "./amazon-native-signin";
import { createHostActions } from "./host-actions";
import { detectInstallKind } from "./install-kind";
import { configPaths, resolveConfigDir } from "./paths";
import { configureProviderHost } from "./provider-host";
import { createDesktopWakeTransport } from "./wake";
import { createSecretStore, keychainName } from "./secret-store";
import { previewUpdate, type Updater } from "./updater";
import { createStartup, openedAtLogin } from "./startup";
import { createTrayMode, linuxTrayAvailable, type RunText } from "./tray";
import { fitWindowState, readWindowState, trackWindowState, writeWindowState } from "./window-state";
import appIcon from "../../build/icons/256x256.png?asset";
import trayBlack16 from "../../build/tray/png/meshly-tray-black-16.png?asset";
import trayBlack22 from "../../build/tray/png/meshly-tray-black-22.png?asset";
import trayBlack32 from "../../build/tray/png/meshly-tray-black-32.png?asset";
import trayBlack44 from "../../build/tray/png/meshly-tray-black-44.png?asset";
import trayWhite16 from "../../build/tray/png/meshly-tray-white-16.png?asset";
import trayWhite22 from "../../build/tray/png/meshly-tray-white-22.png?asset";
import trayWhite32 from "../../build/tray/png/meshly-tray-white-32.png?asset";
import trayWhite44 from "../../build/tray/png/meshly-tray-white-44.png?asset";
import trayTemplateIcon from "../../build/tray/meshly-trayTemplate.png?asset";
import trayTemplateIcon2x from "../../build/tray/meshly-trayTemplate@2x.png?asset";
import { isAmazonAllowedNavigation } from "../core/eero/amazonNative";

/** Matches --titlebar-height in the renderer's index.css. */
const TITLEBAR_HEIGHT = 44;
/** The Windows and Linux controls overlay covers the whole titlebar strip. */
const OVERLAY_HEIGHT = TITLEBAR_HEIGHT;
/**
 * The overlay behind the native window controls is transparent, as in T3
 * Code, so the page's own titlebar (and its grain) shows through and the
 * buttons sit on exactly the same surface. `#00000000` does not work
 * correctly on Linux, hence the 1/255 alpha (T3's DesktopWindow.ts).
 */
const OVERLAY_COLOR = "#01000000";

const argv = process.argv;
const cliIndex = argv.indexOf("--cli");
const isCli = cliIndex !== -1;
/** When the app became ready in a CLI run (cliExitDelay). */
let cliReadyAt: number | null = null;
/**
 * Ends a CLI run. On Windows it first lets Chromium's startup settle after
 * `ready` (cliExitDelay in src/main/cli-host.ts), or the exit can crash with
 * 0xC0000005 and lose the exit code. After ready it uses app.exit, which
 * shuts Chromium down in order.
 */
const cliExit = (code: number): void => {
  if (!app.isReady()) {
    process.exit(code);
    return;
  }
  const delay = cliExitDelay(process.platform, cliReadyAt, Date.now());
  if (delay > 0) setTimeout(() => app.exit(code), delay);
  else app.exit(code);
};
// The CLI is always headless: errors go to stderr, never a native dialog.
if (isCli) guardCliHost({ dialog, process, stderr: (text) => process.stderr.write(text), exit: cliExit });
const isDemo = process.env.MESH_UI_DEMO === "1" || (!isCli && argv.includes("--demo"));
const isFake = import.meta.env.DEV && !isCli && process.env.MESH_UI_FAKE === "1";
const isHeadless = !isCli && process.env.MESH_UI_HEADLESS === "1";

let mainWindow: BrowserWindow | null = null;
let monitoring: ReturnType<typeof startAppMonitoring> | undefined;
const desktopWanTransport = !isCli && !isDemo && !isFake && !isHeadless && process.platform === "darwin"
  ? createDesktopWanTransport() : undefined;
let desktopUpdater: Updater | undefined;
let quittingForExit = false;
let checkingQuitUpdate = false;
let updateHandoff = false;
let skipUpdateOnQuit = false;
let startMonitoring: (() => void) | undefined;
const windowWrites = new Set<Promise<unknown>>();

async function finishWindowWrites(): Promise<void> {
  while (windowWrites.size) await Promise.allSettled([...windowWrites]);
}

// ---------------------------------------------------------------------------
// Paths. Must run before the app is ready.

app.setName("Meshly");
if (process.platform === "linux") app.setDesktopName("meshly.desktop");
if (process.platform === "win32") app.setAppUserModelId("local.eeronetwork.app");
const userDataSwitch = app.commandLine.getSwitchValue("user-data-dir");
const configDir =
  isFake && !userDataSwitch && !process.env.MESH_UI_USER_DATA_DIR
    ? mkdtempSync(path.join(os.tmpdir(), "meshly-fake-"))
    : resolveConfigDir({ appData: app.getPath("appData"), userDataSwitch, env: process.env });
const paths = configPaths(configDir);
app.setPath("userData", configDir);
// The CLI shares session.json, settings.json and the safeStorage key, but not
// Chromium's profile files, so it can run next to an open window.
if (isCli) app.setPath("sessionData", paths.cliSessionData);

// ---------------------------------------------------------------------------
// Engine

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/;

/** Dev only: origin of the fake eero server, starting it when none is given. */
async function fakeOrigin(): Promise<string | undefined> {
  if (!import.meta.env.DEV || !isFake) return undefined;
  const given = process.env.MESH_UI_FAKE_ORIGIN;
  if (given) {
    if (!LOCAL_ORIGIN.test(given)) throw new Error("MESH_UI_FAKE_ORIGIN must be a loopback http origin, e.g. http://127.0.0.1:4010.");
    return given;
  }
  // A glob, not an import, so release builds never resolve or bundle it.
  const loaders = import.meta.glob<typeof import("../../test/fake-eero/server")>("../../test/fake-eero/server.ts");
  const load = Object.values(loaders)[0];
  if (!load) throw new Error("MESH_UI_FAKE=1 needs test/fake-eero/server.ts, or set MESH_UI_FAKE_ORIGIN.");
  const origin = await (await load()).createFakeEero().listen();
  console.log(`[meshly] fake eero server at ${origin}, config in ${configDir}`);
  return origin;
}

type EngineMode = { mode: "demo" } | { mode: "live" } | { mode: "fake"; origin: string; secrets: SecretStore };

/** `MESH_UI_UPDATE_STATE` in unpackaged headless runs: a fixed update state for ui:shot (src/main/updater.ts). */
const updatePreview = isHeadless ? previewUpdate(process.env, app.isPackaged) : null;

/** How this copy was installed (src/main/install-kind.ts). Read once. */
const installKind = updatePreview?.install ?? detectInstallKind({
  packaged: app.isPackaged,
  platform: process.platform,
  env: process.env,
  resourcesPath: process.resourcesPath,
  exePath: process.execPath,
  readText: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
});

/**
 * Set once this instance has handed the window over to a new one (demo
 * switch under the dev server): closing its windows must not quit it.
 */
let handedOff = false;

/**
 * The demo switch under `pnpm dev` (src/main/demo-switch.ts): a relaunch would
 * end electron-vite and its dev server, so start the new instance as a child
 * instead, close this one's windows, and exit with the child.
 */
function devHandOff(args: string[]): void {
  handedOff = true;
  const child = spawnProcess(process.execPath, args, { stdio: "inherit", env: process.env });
  child.on("exit", (code) => app.exit(code ?? 0));
  child.on("error", () => app.exit(1));
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
}

/** The window's host actions (updater, CLI install, demo relaunch, request log, Amazon sign-in). The CLI host gets none. */
function windowActions(settings: SettingsStore, dir: string): HostActions {
  const actions = createHostActions({
    install: installKind,
    allowUpdates: app.isPackaged && !isDemo && !isFake && !isHeadless && !userDataSwitch && !process.env.MESH_UI_USER_DATA_DIR,
    exePath: process.execPath,
    env: process.env,
    resourcesPath: process.resourcesPath,
    quitAppImage: (restart, target) => {
      if (restart) app.relaunch({ execPath: target, args: [] });
      app.quit();
    },
    settings: () => settings.reload?.() ?? settings.get(),
    beforeUpdateInstall: async () => {
      updateHandoff = true;
      await finishWindowWrites();
      trayMode.quitting();
      await monitoring?.stop();
      monitoring = undefined;
    },
    onInstallFailed: () => {
      updateHandoff = false;
      if (checkingQuitUpdate) {
        quittingForExit = true;
        app.quit();
      } else {
        void trayMode.cancelQuit();
        startMonitoring?.();
      }
    },
    onUpdate: (status) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.event, { type: "update.changed", status });
    },
    updatePreview: updatePreview?.status ?? null,
    demoSwitch: { app, argv: process.argv, env: process.env, handOff: devHandOff },
    requestLog: { path: requestLogPath(dir), shell },
    appVersion,
    platform: process.platform,
    // Demo never opens Amazon; the command still goes through the host action.
    ...(isDemo ? { amazonInstantToken: "demo" } : {}),
    amazonParent: () => mainWindow,
  });
  desktopUpdater = actions.update;
  const relaunch = actions.relaunch;
  if (relaunch) actions.relaunch = { demo: async (enabled) => {
    skipUpdateOnQuit = true;
    try {
      await relaunch.demo(enabled);
    } catch (err) {
      skipUpdateOnQuit = false;
      throw err;
    }
  } };
  return {
    ...actions,
    tray: trayAction,
    startup: startupAction,
    monitoringChanged: () => monitoring?.wake(),
    ...(desktopWanTransport ? { wanProbe: {
      readLan: desktopWanTransport.readLan,
      changed: (networkId: string) => monitoring?.probeChanged(networkId),
    } } : {}),
  };
}

const syntheticWake: WakeTransport = {
  async resolveRoute(input) {
    const subnet = wakeSubnet(input.lan);
    const desktop = input.devices.find((device) =>
      device.connected && !device.blocked && !device.paused && device.ssid === "main" &&
      device.ipv4 && subnet?.containsHost(device.ipv4));
    if (!subnet || !desktop?.ipv4) return null;
    return selectWakeInterface(input, [{
      name: "synthetic",
      internal: false,
      sourceIp: desktop.ipv4,
      mac: desktop.mac,
      netmask: subnet.netmask,
    }]);
  },
  async send() {},
};

/** The engine for any surface. Only live mode reads or writes the saved session. */
async function buildEngine(m: EngineMode, surface: Surface, dir: string, settings: SettingsStore): Promise<Engine> {
  let backend: Backend;
  if (m.mode === "demo") {
    backend = createDemoBackend();
  } else {
    const secrets = m.mode === "fake" ? m.secrets : createSecretStore({ file: configPaths(dir).session, safeStorage, platform: process.platform });
    const userAgent = (await settings.get()).userAgent;
    // Every eero request is logged (redacted) for bug reports; see src/core/eero/requestLog.ts.
    const onLog = fileRequestLog(requestLogPath(dir), surface);
    backend = createEeroBackend({ secrets, userAgent, onLog, ...(m.mode === "fake" ? { origin: m.origin } : {}) });
  }
  const fixture = m.mode !== "live";
  const opsDir = path.join(dir, fixture ? `operations-${m.mode}` : "operations");
  const options = { allowLoopbackFixtures: fixture };
  const configuration = createOperationsConfigStore(opsDir, options);
  const allowedDestinations = await loadOperationsDestinations(path.join(opsDir, "destinations.json"), options);
  return createEngine({
    backend,
    ...await configureProviderHost({ backend, mode: m.mode, env: process.env }),
    settings,
    surface,
    operationsOptions: {
      configuration,
      allowedDestinations,
      delivery: options,
      authorize: m.mode === "demo" ? undefined : async site => {
        const permissions = await backend.network.permissions(site.id);
        return permissions.role === "owner" && permissionFor(permissions, "network")?.update === true;
      },
    },
    ...(surface === "ui" && (!isHeadless || m.mode !== "live")
      ? { timers: new TimerService({ path: path.join(dir, `timers-${m.mode}.json`) }) }
      : {}),
    host: {
      version: appVersion,
      electron: process.versions.electron ?? null,
      configDir: dir,
      keychainName: m.mode === "live" ? keychainName(safeStorage, process.platform) : null,
      install: installKind,
      ...(surface === "ui" ? {
        actions: {
          ...windowActions(settings, dir),
          ...(!isHeadless || m.mode !== "live" ? { wake: m.mode === "live" ? createDesktopWakeTransport() : syntheticWake } : {}),
        },
      } : {}),
    },
  });
}

async function createAppEngine(): Promise<Engine> {
  // Demo never touches the session or the saved settings.
  if (isDemo) return buildEngine({ mode: "demo" }, "ui", configDir, memorySettings(DEMO_SETTINGS));
  const settings = fileSettings(paths.settings);
  const origin = await fakeOrigin();
  if (origin) {
    // The fake config dir is a throwaway one, so its session file is too.
    const secrets = createSecretStore({ file: paths.session, safeStorage, platform: process.platform });
    return buildEngine({ mode: "fake", origin, secrets }, "ui", configDir, settings);
  }
  return buildEngine({ mode: "live" }, "ui", configDir, settings);
}

/** In-memory session for `--fake` without a throwaway config dir. */
function memorySecrets(): SecretStore {
  let token: string | null = null;
  return {
    load: async () => token,
    save: async (t) => {
      token = t;
      return "memory";
    },
    clear: async () => {
      token = null;
    },
    storage: async () => "memory",
  };
}

/** The Electron CLI host: nodeHost's terminal handling plus the live backend and this app's paths. */
function electronCliHost(): CliHost {
  // Electron exposes an already-ended process.stdin on Windows. Read the
  // descriptor inherited from the launcher, and leave its lifetime to the OS.
  const base = nodeHost({
    dev: !app.isPackaged,
    stdin: process.platform === "win32" ? () => createReadStream("", { fd: 0, autoClose: false }) : undefined,
  });
  return {
    ...base,
    async createEngine({ mode, surface, userDataDir }) {
      const dir = userDataDir ? path.resolve(userDataDir) : configDir;
      const given = Boolean(userDataDir || userDataSwitch);
      if (mode === "demo") return buildEngine({ mode: "demo" }, surface, dir, given ? fileSettings(configPaths(dir).settings, DEMO_SETTINGS) : memorySettings(DEMO_SETTINGS));
      if (mode === "fake") {
        // runCli only allows --fake when host.dev, that is, an unpackaged build.
        const origin = process.env.MESH_UI_FAKE_ORIGIN ?? "";
        if (!LOCAL_ORIGIN.test(origin)) {
          throw new Error("--fake needs MESH_UI_FAKE_ORIGIN set to the local fake eero server, e.g. http://127.0.0.1:4010.");
        }
        // Never the real session: a file only in a config dir given for this run.
        const secrets = given ? createSecretStore({ file: configPaths(dir).session, safeStorage, platform: process.platform }) : memorySecrets();
        return buildEngine({ mode: "fake", origin, secrets }, surface, dir, given ? fileSettings(configPaths(dir).settings) : memorySettings());
      }
      return buildEngine({ mode: "live" }, surface, dir, fileSettings(configPaths(dir).settings));
    },
  };
}

// ---------------------------------------------------------------------------
// Tray (src/main/tray.ts)

/** Runs a command for its stdout (the Linux tray check); null when it is missing or fails. */
const runText: RunText = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 2000, encoding: "utf8" }, (err, stdout) => resolve(err ? null : stdout)));

/** The monochrome tray glyphs (build/tray/png, `pnpm icons --tray`): white for dark taskbars and panels, black for light ones. */
const TRAY_GLYPHS = {
  win32: { white: [trayWhite16, trayWhite32], black: [trayBlack16, trayBlack32] },
  linux: { white: [trayWhite22, trayWhite44], black: [trayBlack22, trayBlack44] },
} as const;

/** Whether the taskbar or panel the icon sits on is dark. Windows themes its taskbar apart from apps. */
const darkPanel = () => (process.platform === "win32" ? nativeTheme.shouldUseDarkColorsForSystemIntegratedUI : nativeTheme.shouldUseDarkColors);

/**
 * The tray icon, always the monochrome mesh glyph: a template image in the
 * macOS menu bar (macOS tints it), and on Windows and Linux white or black
 * to suit the taskbar or panel, swapped when the OS theme changes.
 */
function trayImage(): Electron.NativeImage {
  const [one, two] =
    process.platform === "darwin" ? [trayTemplateIcon, trayTemplateIcon2x] : TRAY_GLYPHS[process.platform === "win32" ? "win32" : "linux"][darkPanel() ? "white" : "black"];
  const image = nativeImage.createFromBuffer(readFileSync(one), { scaleFactor: 1 });
  image.addRepresentation({ scaleFactor: 2, buffer: readFileSync(two) });
  if (process.platform === "darwin") image.setTemplateImage(true);
  return image;
}

/** The tray icon while it shows, so a theme change can swap its glyph. */
let trayIcon: Tray | null = null;

/** Shows, restores and focuses the window, creating it when there is none. */
function showWindow(): BrowserWindow {
  const win = mainWindow ?? createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return win;
}

const trayMode = createTrayMode({
  platform: process.platform,
  available: async () => process.platform !== "linux" || linuxTrayAvailable(runText),
  create(menu) {
    const tray = new Tray(trayImage());
    trayIcon = tray;
    tray.setToolTip("Meshly");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Meshly", click: menu.open },
        { type: "separator" },
        { label: "Quit Meshly", click: menu.quit },
      ]),
    );
    // macOS opens the menu on click; Windows and Linux open the window.
    if (process.platform !== "darwin") tray.on("click", menu.open);
    return tray;
  },
  open: () => void showWindow(),
  quit: () => app.quit(),
});

function setTrayMenu(open: () => void, quit: () => void, guestTimer?: { timer: TimerState; cancel(): void }) {
  if (!trayIcon || trayIcon.isDestroyed()) return;
  const remainingMinutes = guestTimer && Math.ceil((guestTimer.timer.expiresAt - Date.now()) / 60_000);
  trayIcon.setContextMenu(Menu.buildFromTemplate([
    { label: `Open ${app.name}`, click: open },
    ...(guestTimer ? [
      { type: "separator" as const },
      { label: remainingMinutes && remainingMinutes > 0 ? `Guest Wi-Fi shuts off in ${remainingMinutes} min` : "Guest Wi-Fi shutoff pending", enabled: false },
      { label: "Keep guest Wi-Fi on", click: guestTimer.cancel },
    ] : []),
    { type: "separator" },
    { label: `Quit ${app.name}`, click: quit },
  ]));
}

function runDesktopTimers(engine: Engine) {
  if (!engine.processTimers) return;
  let stopped = false;
  let inFlight = false;
  let refreshNumber = 0;
  const open = () => void showWindow();
  const quit = () => app.quit();

  async function refreshTray() {
    if (stopped || !trayIcon || trayIcon.isDestroyed()) return;
    const request = ++refreshNumber;
    const networkId = engine.selectedNetworkId();
    const status = networkId && await engine.execute<TimerState[]>("timer.list", {
      networkId, target: { kind: "guest" }, activeOnly: true,
    });
    if (stopped || request !== refreshNumber || networkId !== engine.selectedNetworkId()) return;
    const timer = status && status.ok ? status.result.find((row) => row.active) : undefined;
    setTrayMenu(open, quit, timer && networkId ? {
      timer,
      cancel() {
        if (networkId !== engine.selectedNetworkId()) return;
        void engine.execute("timer.cancel", { networkId, target: { kind: "guest" }, timer: timer.id })
          .then(refreshTray).catch(() => undefined);
      },
    } : undefined);
  }

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await engine.processTimers?.();
      await refreshTray();
    } finally {
      inFlight = false;
    }
  };
  const trigger = () => void tick().catch(() => undefined);
  const interval = setInterval(trigger, 30_000);
  interval.unref();
  powerMonitor.on("resume", trigger);
  const removeListener = engine.onEvent((event) => {
    if (event.type === "network.selected" || event.type === "session.changed") setTrayMenu(open, quit);
    if (event.type !== "update.changed") void refreshTray().catch(() => undefined);
  });
  app.once("before-quit", () => {
    stopped = true;
    clearInterval(interval);
    removeListener();
    powerMonitor.removeListener("resume", trigger);
  });
  trigger();
}

/** How long a Linux login launch waits for the panel's tray host before showing the window. */
const LOGIN_TRAY_WAIT_MS = 20_000;

/** Shows the tray icon, retrying every second for up to `waitMs` while no tray host is there yet. */
async function waitForTray(waitMs: number): Promise<boolean> {
  const until = Date.now() + waitMs;
  for (;;) {
    if (await trayMode.apply(true)) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * The window's `tray` host action. Headless runs report a tray (for
 * screenshots of the setting) but never make one.
 */
const trayAction: NonNullable<HostActions["tray"]> = isHeadless
  ? { available: async () => true, apply: async () => false }
  : {
      available: async () => process.platform !== "linux" || linuxTrayAvailable(runText),
      apply: (on) => trayMode.apply(on),
    };

/**
 * The window's `startup` host action (src/main/startup.ts). Headless runs
 * keep it in memory, so a screenshot never adds a real login item.
 */
const startupAction: NonNullable<HostActions["startup"]> = isHeadless
  ? (() => {
      let enabled = false;
      const status = async () => ({ supported: true, enabled });
      return { status, set: async (on: boolean) => ((enabled = on), status()) };
    })()
  : createStartup({
      platform: process.platform,
      install: installKind,
      exePath: process.execPath,
      env: process.env,
      home: os.homedir(),
      login: { get: (o) => app.getLoginItemSettings(o), set: (s) => app.setLoginItemSettings(s) },
      fs: {
        exists: existsSync,
        read: (f) => readFileSync(f, "utf8"),
        write: (f, text) => {
          mkdirSync(path.dirname(f), { recursive: true });
          writeFileSync(f, text, "utf8");
        },
        remove: (f) => rmSync(f, { force: true }),
      },
    });

// ---------------------------------------------------------------------------
// Window

/** `hidden`: a login launch with tray mode on stays in the tray until opened. */
function createWindow({ hidden = false }: { hidden?: boolean } = {}): BrowserWindow {
  const dark = nativeTheme.shouldUseDarkColors;
  const isMac = process.platform === "darwin";
  // Headless runs (ui:shot) always use the default size, so screenshots match.
  const limits = { width: 1200, height: 780, minWidth: 760, minHeight: 480 };
  const bounds = fitWindowState(
    isHeadless ? null : readWindowState(paths.windowState),
    [screen.getPrimaryDisplay(), ...screen.getAllDisplays()].map((d) => d.workArea),
    limits,
  );
  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: limits.minWidth,
    minHeight: limits.minHeight,
    title: "Meshly",
    // Packaged Windows uses the executable's multi-resolution icon. Linux
    // needs an explicit window icon, even when the desktop entry has one.
    ...(!isMac && (process.platform === "linux" || !app.isPackaged) ? { icon: appIcon } : {}),
    show: false,
    backgroundColor: dark ? "#000000" : "#fcfcfc",
    ...(isMac
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 15 } }
      : isHeadless
        ? { titleBarStyle: "hidden" }
        : {
            titleBarStyle: "hidden",
            titleBarOverlay: {
              color: OVERLAY_COLOR,
              symbolColor: dark ? "#f5f5f5" : "#18181b",
              height: OVERLAY_HEIGHT,
            },
          }),
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Live rates keep their 4 s burst reads while the window is minimized or hidden.
      backgroundThrottling: false,
      ...(isHeadless ? { offscreen: true } : {}),
    },
  });

  // Ctrl+R / Cmd+R and F5 never reload the window: main catches them and hands them to the renderer's
  // shortcut registry, which runs whatever they are bound to (F5 is Refresh by default).
  // (F12 opens the app's own dev tools panel; the renderer handles it.)
  const win = mainWindow;
  // A reload or a closed window ends any dev tools recording; the new page starts with it off.
  // did-navigate fires for loads and reloads only, not the in-page hash changes between pages.
  win.webContents.on("did-navigate", () => setInspector(null));
  win.webContents.on("render-process-gone", () => setInspector(null));
  win.on("closed", () => setInspector(null));
  win.webContents.on("before-input-event", (event, input) => {
    const combo = caughtKey(input, process.platform);
    if (combo === null) return;
    event.preventDefault();
    win.webContents.send(IPC.caughtKey, combo);
  });

  if (!isHeadless) {
    trackWindowState(win, (state) => writeWindowState(paths.windowState, state));
    win.once("ready-to-show", () => {
      if (hidden) return;
      if (bounds.maximized) win.maximize();
      win.show();
    });
  }
  mainWindow.on("closed", () => (mainWindow = null));
  // Tray mode: closing (and on Windows and Linux minimizing) hides the window instead.
  win.on("close", (event) => {
    if (trayMode.close(win)) event.preventDefault();
  });
  win.on("minimize", () => void trayMode.minimize(win));
  // Windows logging off or shutting down: let the window close.
  win.on("session-end", () => trayMode.quitting());

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
  return mainWindow;
}

/** True for URLs that belong to the app itself (dev server or built files). */
function isAppUrl(url: string): boolean {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) return url.startsWith(devUrl);
  return url.startsWith(pathToFileURL(path.join(__dirname, "../renderer/")).href);
}

// The renderer can reach the token-holding main process over IPC, so it must
// only ever run our own code: no navigating away, no popups, no webviews.
// Amazon sign-in is the one exception: an ephemeral BrowserWindow with no
// preload may navigate Amazon hosts (see amazon-native-signin.ts).
app.on("web-contents-created", (_e, contents) => {
  contents.on("will-navigate", (event, url) => {
    if (isAmazonSignInContents(contents)) {
      if (!isAmazonAllowedNavigation(url)) event.preventDefault();
      return;
    }
    if (!isAppUrl(url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  // Open external links in the user's browser, never inside the app.
  // Amazon sign-in forces popups into the same window (set in amazon-native-signin).
  contents.setWindowOpenHandler(({ url }) => {
    if (isAmazonSignInContents(contents)) {
      if (isAmazonAllowedNavigation(url)) void contents.loadURL(url);
      return { action: "deny" };
    }
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
});

/** The native save dialog for `window.mesh.saveFile`; the path never leaves main. */
const saveFileHost: SaveFileHost = {
  async choosePath(name, ext) {
    const scratch = process.env.MESH_UI_SAVE_DIR;
    if (isHeadless && scratch) return path.join(scratch, name);
    const options = {
      defaultPath: path.join(app.getPath("downloads"), name),
      filters: [{ name: SAVE_EXTS[ext], extensions: [ext] }],
    };
    const r = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    return r.canceled || !r.filePath ? null : r.filePath;
  },
  write: (file, text) => writeFile(file, text, "utf8"),
};

/** Shown alerts, held so their click handlers are not garbage collected. */
const shownAlerts = new Set<Notification>();

/** Desktop alerts with Electron `Notification` (src/main/notify.ts checks them first). */
const notifyHost: NotifyHost = {
  show(alert, onClick) {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: alert.title,
      body: alert.body,
      ...(process.platform === "linux" ? { icon: appIcon } : {}),
    });
    const forget = () => shownAlerts.delete(n);
    n.on("click", () => {
      forget();
      onClick();
    });
    n.on("close", forget);
    shownAlerts.add(n);
    n.show();
  },
  open(click) {
    if (!mainWindow) {
      const win = createWindow();
      win.webContents.once("did-finish-load", () => win.webContents.send(IPC.notifyClick, click));
      return;
    }
    showWindow().webContents.send(IPC.notifyClick, click);
  },
};

function lockDownSession(): void {
  // The app needs no camera, mic, location, notifications, etc.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

// ---------------------------------------------------------------------------
// Start

if (isCli) {
  app.dock?.hide();
  void app.whenReady().then(() => {
    cliReadyAt = Date.now();
    lockDownSession();
    return cliMain(argv.slice(cliIndex + 1), electronCliHost(), cliExit);
  });
} else {
  if (isHeadless && process.platform === "darwin") app.setActivationPolicy("accessory");
  void app.whenReady().then(async () => {
    lockDownSession();
    // Offscreen tests must not acquire the lock used by the desktop app.
    if (!isHeadless && !app.requestSingleInstanceLock()) {
      app.quit();
      return;
    }
    if (!isHeadless && !app.isPackaged) app.dock?.setIcon(appIcon);
    const engine = await createAppEngine();
    const saved = await engine.execute<AppSettings>("app.settings.get");
    const runInTray = !isHeadless && saved.ok && saved.result.runInTray;
    const windowCommands = new Map(engine.commands().map(({ id, effect }) => [id, effect]));
    registerIpc(ipcMain, {
      engine,
      execute: async (id, params, options) => {
        if (windowCommands.get(id) === "query" || id === "app.update.install") {
          return engine.execute(id, params, options);
        }
        if (updateHandoff || checkingQuitUpdate) return { ok: false, error: { code: "bad_params", message: "Meshly is closing. Try again when it opens." } };
        const pending = engine.execute(id, params, options);
        windowWrites.add(pending);
        try {
          return await pending;
        } finally {
          windowWrites.delete(pending);
        }
      },
      isAppUrl,
      broadcast: (channel, event) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, event);
      },
      setTitlebarColors: (colors) => {
        if (!mainWindow || process.platform === "darwin" || isHeadless) return;
        // Only the symbol colour follows the theme; the overlay stays transparent.
        mainWindow.setTitleBarOverlay({ color: OVERLAY_COLOR, symbolColor: colors.symbolColor, height: OVERLAY_HEIGHT });
      },
      saveFile: saveFileHost,
      ...(isHeadless ? {} : { notify: notifyHost }),
      themes: createOpenVsx((url, init) => fetch(url, init)),
      devtools: { available: !isDemo, openElectron: () => mainWindow?.webContents.openDevTools({ mode: "right" }) },
    });
    startMonitoring = () => { monitoring = startAppMonitoring(engine, isHeadless ? undefined : notifyHost, desktopWanTransport); };
    startMonitoring();
    powerMonitor.on("suspend", () => monitoring?.power(true));
    powerMonitor.on("resume", () => monitoring?.power(false));
    // The tray comes first, so a login launch knows whether it may stay hidden in it.
    // A login launch with tray mode on always starts hidden in the tray. At login a Linux panel's
    // tray host may come up after us, so wait for it a while before giving up and showing the window.
    const atLogin = runInTray && openedAtLogin(process.platform, argv, { get: () => app.getLoginItemSettings() });
    const inTray = runInTray ? await waitForTray(atLogin && process.platform === "linux" ? LOGIN_TRAY_WAIT_MS : 0) : false;
    createWindow({ hidden: inTray && atLogin });
    runDesktopTimers(engine);
    if (!isHeadless) {
      app.on("second-instance", () => void showWindow());
      app.on("activate", () => {
        // The Dock icon brings back a window hidden to the tray, or makes a new one.
        if (mainWindow && !mainWindow.isVisible()) mainWindow.show();
        else if (BrowserWindow.getAllWindows().length === 0) createWindow();
      });
    }
    powerMonitor.on("shutdown", () => {
      skipUpdateOnQuit = true;
      trayMode.quitting();
      void monitoring?.stop();
    });
    // Light or dark taskbar: the tray glyph follows (macOS tints its template image itself).
    nativeTheme.on("updated", () => {
      if (trayIcon && !trayIcon.isDestroyed() && process.platform !== "darwin") trayIcon.setImage(trayImage());
    });
  });

  // Every real quit (tray menu, Cmd+Q, app menu) lets the window close.
  app.on("before-quit", (event) => {
    trayMode.quitting();
    if (quittingForExit || desktopUpdater?.isInstalling()) return;
    event.preventDefault();
    if (checkingQuitUpdate) return;
    checkingQuitUpdate = true;
    void (async () => {
      await finishWindowWrites();
      try {
        if (!skipUpdateOnQuit && await desktopUpdater?.installOnQuit()) return;
        await monitoring?.stop();
      } catch (err) {
        console.error("Meshly could not finish update or monitoring shutdown.", err instanceof Error ? err.name : "Error");
      }
      if (!desktopUpdater?.isInstalling()) {
        monitoring = undefined;
        desktopUpdater?.stop();
        quittingForExit = true;
        app.quit();
      }
    })();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !handedOff) app.quit();
  });
}

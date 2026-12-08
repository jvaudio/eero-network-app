/** Meshly release checks and opted-in installation, backed by electron-updater. */
import { execFile } from "node:child_process";
import path from "node:path";
import { CommandError } from "../core/errors";
import type { AppSettings, InstallKind, UpdateState, UpdateStatus } from "../core/model";
import type { HostActions } from "../core/spec";
import { RELEASE_OWNER, RELEASE_REPO } from "../shared/release";
import { appImageBackend, type readAppImageTrust, writableAppImage } from "./appimage-update";

/** The slice of electron-updater's `AppUpdater` this module uses. */
export interface UpdaterBackend {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall?: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  selectChannel?(channel: UpdateStatus["channel"]): void;
  on(event: "checking-for-update", listener: () => void): unknown;
  on(event: "update-available" | "update-not-available" | "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "download-progress", listener: (p: { percent: number }) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void | Promise<void>;
}

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type UpdaterDeps = {
  install: InstallKind;
  /** True when this run is allowed to access the fork release feed. */
  feedConfigured: boolean;
  settings(): Promise<Pick<AppSettings, "autoCheckUpdates" | "installUpdatesOnQuit" | "updateChannel">>;
  /** Settles window work before handing off to the installer. */
  beforeInstall?: (restart: boolean) => Promise<void>;
  /** The platform-specific release asset for check-only packages. */
  downloadUrl?: (version: string) => string | undefined;
  /** Lets the native quit proceed if its asynchronous update handoff fails. */
  onInstallFailed?: () => void;
  /** Called with the new status whenever it changes (the host sends `update.changed`). */
  onChange(status: UpdateStatus): void;
  /** Loads electron-updater; only called for install kinds that update. */
  load(): Promise<UpdaterBackend>;
  /**
   * Whether this copy can install an update itself. Default true; macOS
   * passes `macSignedForUpdates`. False: check only, report `available`.
   */
  selfInstall?: () => Promise<boolean>;
  /** A fixed status for headless screenshots (`previewUpdate`); no checks run. */
  preview?: Omit<UpdateStatus, "channel"> | null;
  timers?: Timers;
  now?: () => number;
  /** 0..1, for the jitter. */
  random?: () => number;
};

export type Updater = NonNullable<HostActions["update"]> & {
  /** True once a verified, opted-in install has taken over this quit. */
  installOnQuit(): Promise<boolean>;
  /** Prevents a native install's own quit event from trying to install again. */
  isInstalling(): boolean;
  stop(): void;
};

export const FIRST_CHECK_MS = 10_000;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
export const JITTER_MS = 15 * 60 * 1000;

/** Install kinds that update themselves. */
const SELF_UPDATING: ReadonlySet<InstallKind> = new Set(["mac", "nsis", "appimage"]);

/** One short line for an updater error; electron-updater messages can carry whole HTTP responses. */
export function shortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|net::ERR_/.test(raw)) return "Could not reach GitHub.";
  if (/\b404\b/.test(raw)) return "No update information found on GitHub.";
  const line = (raw.split("\n")[0] ?? "").trim() || "Update check failed.";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

type Inner = { state: Exclude<UpdateState, "off" | "unsupported">; version: string | null; checkedAt: string | null; progress: number | null; error: string | null };

export function createUpdater(deps: UpdaterDeps): Updater {
  const timers: Timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const supported = deps.install !== "dev" && deps.feedConfigured && !deps.preview;
  const installable = supported && SELF_UPDATING.has(deps.install);
  const canInstall = () => installable
    ? Promise.resolve().then(() => deps.selfInstall?.() ?? true).catch(() => false)
    : Promise.resolve(false);
  const initial: Inner = { state: "idle", version: null, checkedAt: null, progress: null, error: null };
  let inner = initial;
  let channel: UpdateStatus["channel"] | null = null;
  let channelGeneration = 0;
  let checkedGeneration = -1;
  let backend: Promise<UpdaterBackend | null> | null = null;
  let timer: unknown = null;
  let stopped = false;
  let checking: Promise<void> | null = null;
  let downloading: Promise<void> | null = null;
  let downloadedVersion: string | null = null;
  let installing = false;
  let automaticInstall = false;
  let installError: string | null = null;
  let installWatchdog: unknown = null;

  const status = async (): Promise<UpdateStatus> => {
    const { autoCheckUpdates, updateChannel } = await deps.settings();
    if (deps.preview) return { ...deps.preview, channel: updateChannel };
    if (!supported) return { ...initial, state: "unsupported", channel: updateChannel, canInstall: false };
    const value = channel === updateChannel && checkedGeneration === channelGeneration ? inner : initial;
    const selfInstall = await canInstall();
    return {
      ...value,
      state: value.state === "idle" && !autoCheckUpdates && !value.checkedAt ? "off" : value.state,
      channel: updateChannel,
      canInstall: selfInstall,
      ...(!selfInstall && value.version ? { downloadUrl: deps.downloadUrl?.(value.version) } : {}),
    };
  };

  const publish = () => void status().then(deps.onChange, () => {});
  const set = (patch: Partial<Inner>) => {
    inner = { ...inner, ...patch };
    publish();
  };
  const resetInstall = () => {
    if (installWatchdog !== null) timers.clearTimeout(installWatchdog);
    installWatchdog = null;
    installing = false;
  };
  const fail = (err: unknown) => {
    const code = (err as { code?: unknown } | null)?.code;
    const noRelease = code === "ERR_UPDATER_NO_PUBLISHED_VERSIONS" ||
      ((code === "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" || code === "ERR_UPDATER_INVALID_RELEASE_FEED") &&
        /\b404\b|No published versions on GitHub/i.test(String(err)));
    set(noRelease
      ? { state: "channel-empty", version: null, progress: null, error: null, checkedAt: new Date(now()).toISOString() }
      : { state: "error", progress: null, error: shortError(err) });
  };

  const getBackend = (): Promise<UpdaterBackend | null> => {
    backend ??= deps.load().then((u) => {
      // Meshly owns download and quit policy, including macOS's asynchronous native handoff.
      u.autoDownload = false;
      u.autoInstallOnAppQuit = false;
      u.allowDowngrade = false;
      u.on("update-available", ({ version }) => set({ state: "available", version, progress: null, error: null, checkedAt: new Date(now()).toISOString() }));
      u.on("update-not-available", () => set({ ...initial, checkedAt: new Date(now()).toISOString() }));
      u.on("download-progress", ({ percent }) => {
        const progress = Math.max(0, Math.min(1, Math.floor(percent) / 100));
        if (inner.state === "downloading" && inner.progress !== progress) set({ progress });
      });
      u.on("update-downloaded", ({ version }) => {
        if (inner.state === "downloading" && inner.version === version) downloadedVersion = version;
      });
      u.on("error", (error) => {
        if (!installing) return; // Check and download promises report their own failures.
        installError = shortError(error);
        resetInstall();
        set({ error: installError });
        deps.onInstallFailed?.();
      });
      return u;
    }, (err: unknown) => {
      fail(err);
      backend = null;
      return null;
    });
    return backend;
  };

  const runDownload = (u: UpdaterBackend, updateChannel: UpdateStatus["channel"]) => {
    if (downloading || installing || channel !== updateChannel || inner.state !== "available") return;
    downloadedVersion = null;
    set({ state: "downloading", progress: 0, error: null });
    downloading = Promise.resolve().then(() => u.downloadUpdate()).then(() => {
      if (inner.state === "downloading" && downloadedVersion === inner.version && downloadedVersion !== null) {
        set({ state: "ready", progress: null });
      } else {
        fail(new Error("The update download did not finish. Check for updates to try again."));
      }
    }).catch(fail).finally(() => { downloading = null; });
  };

  const runCheck = (): Promise<void> => {
    if (!supported || stopped || installing) return Promise.resolve();
    return checking ??= (async () => {
      await downloading;
      if (stopped || installing) return;
      const settings = await deps.settings();
      const { updateChannel } = settings;
      if (channel === updateChannel && checkedGeneration === channelGeneration && inner.state === "ready") return;
      if (channel !== updateChannel || checkedGeneration !== channelGeneration) inner = initial;
      channel = updateChannel;
      checkedGeneration = channelGeneration;
      set({ state: "checking", version: null, progress: null, error: null });
      try {
        const u = await getBackend();
        if (!u) return;
        u.allowPrerelease = updateChannel === "beta";
        u.selectChannel?.(updateChannel);
        await u.checkForUpdates();
        if (inner.state === "checking") set(initial);
        const current = await deps.settings();
        if (current.updateChannel === updateChannel && checkedGeneration === channelGeneration && current.installUpdatesOnQuit && await canInstall()) {
          runDownload(u, updateChannel);
        }
      } catch (err) {
        fail(err);
      }
    })().finally(() => { checking = null; });
  };

  const schedule = (ms: number) => {
    if (!stopped) timer = timers.setTimeout(() => void tick(), ms);
  };
  const tick = async () => {
    timer = null;
    try {
      if ((await deps.settings()).autoCheckUpdates) await runCheck();
    } catch (err) {
      fail(err);
    }
    schedule(CHECK_EVERY_MS + Math.round((random() * 2 - 1) * JITTER_MS));
  };
  const install = async (restart: boolean) => {
    if (installing || !await canInstall()) return false;
    const allowed = async () => {
      const prefs = await deps.settings();
      return inner.state === "ready" && channel === prefs.updateChannel && checkedGeneration === channelGeneration && (restart || prefs.installUpdatesOnQuit);
    };
    if (!await allowed() || installing) return false;
    installing = true;
    try {
      const u = await getBackend();
      if (!u) {
        resetInstall();
        return false;
      }
      await deps.beforeInstall?.(restart);
      if (!await allowed()) {
        resetInstall();
        deps.onInstallFailed?.();
        return false;
      }
      installError = null;
      set({ error: null });
      automaticInstall = !restart;
      u.autoRunAppAfterInstall = restart;
      // Only Squirrel's asynchronous IPC handoff shares the quitting process.
      if (deps.install === "mac") {
        installWatchdog = timers.setTimeout(() => {
          resetInstall();
          installError = "The update installer did not finish starting. Try again from About.";
          set({ error: installError });
          deps.onInstallFailed?.();
        }, 30_000);
      }
      await u.quitAndInstall(true, restart);
      return installing;
    } catch (err) {
      resetInstall();
      installError = shortError(err);
      set({ error: installError });
      deps.onInstallFailed?.();
      return false;
    }
  };

  const download = async () => {
    if (!await canInstall()) throw new CommandError("bad_params", "Downloads are unavailable for this copy of Meshly.");
    const current = await status();
    if (current.state !== "available" && current.state !== "ready" && current.state !== "downloading") {
      throw new CommandError("bad_params", "Check for an available update first.");
    }
    if (current.state === "available") {
      const u = await getBackend();
        if (u && checkedGeneration === channelGeneration && (await deps.settings()).updateChannel === current.channel) runDownload(u, current.channel);
    }
    return status();
  };

  if (supported) schedule(FIRST_CHECK_MS);
  return {
    status,
    async check() {
      await runCheck();
      return status();
    },
    download,
    async preferencesChanged() {
      if (!supported || stopped) return;
      const prefs = await deps.settings();
      if (channel && channel !== prefs.updateChannel) {
        channelGeneration++;
        void Promise.resolve(checking).then(async () => {
          if ((await deps.settings()).autoCheckUpdates) await runCheck();
        }).catch(fail);
      } else if (prefs.installUpdatesOnQuit && inner.state === "available" && await canInstall()) {
        if (checkedGeneration === channelGeneration) void download().catch(fail);
      }
      publish();
    },
    async install() {
      if (!await install(true)) throw new CommandError("bad_params", installError ?? "No update is ready to install.");
    },
    installOnQuit: () => installing ? Promise.resolve(automaticInstall) : install(false),
    isInstalling: () => installing,
    stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      resetInstall();
      timer = null;
    },
  };
}

/** Pin the provider before any check. Packaged metadata still supplies download cache and signing details. */
export function configureReleaseFeed(updater: Pick<import("electron-updater").AppUpdater, "setFeedURL">): void {
  updater.setFeedURL({ provider: "github", owner: RELEASE_OWNER, repo: RELEASE_REPO, private: false });
}

export async function loadElectronUpdater(install: InstallKind, image?: {
  path: string;
  trust: Awaited<ReturnType<typeof readAppImageTrust>>;
  quit(restart: boolean, target: string): void;
}): Promise<UpdaterBackend> {
  const mod = await import("electron-updater");
  // Portable Windows can use NSIS metadata for version checks only. Linux
  // archives have no AppImage runtime, so use a check-only DebUpdater there.
  const u = install === "portable" && process.platform === "linux"
    ? new (mod.DebUpdater ?? mod.default.DebUpdater)()
    : mod.autoUpdater ?? mod.default?.autoUpdater;
  if (!u) throw new Error("electron-updater did not load.");
  configureReleaseFeed(u);
  const supportsUpdate = u.isUpdateSupported;
  u.isUpdateSupported = (info) => {
    const prerelease = /-([^.\+]+)/.exec(info.version.split("+")[0] ?? "")?.[1];
    return (!prerelease || (u.allowPrerelease && prerelease === "beta")) && supportsUpdate(info);
  };
  const selectChannel = (channel: UpdateStatus["channel"]) => {
    u.channel = channel;
    u.allowDowngrade = false; // electron-updater enables it when changing channels.
  };
  if (install === "appimage" && image) {
    const safeImage = appImageBackend(u as import("electron-updater").AppImageUpdater, image.path, image.trust, image.quit);
    return {
      get autoDownload() { return u.autoDownload; },
      set autoDownload(value) { u.autoDownload = value; },
      get autoInstallOnAppQuit() { return u.autoInstallOnAppQuit; },
      set autoInstallOnAppQuit(value) { u.autoInstallOnAppQuit = value; },
      get allowPrerelease() { return u.allowPrerelease; },
      set allowPrerelease(value) { u.allowPrerelease = value; },
      get allowDowngrade() { return u.allowDowngrade; },
      set allowDowngrade(value) { u.allowDowngrade = value; },
      on: u.on.bind(u),
      checkForUpdates: u.checkForUpdates.bind(u),
      selectChannel,
      ...safeImage,
    };
  }
  return Object.assign(u, { selectChannel });
}

export async function appImageCanUpdate(image: string, trust: Awaited<ReturnType<typeof readAppImageTrust>>): Promise<boolean> {
  if (!trust) return false;
  await writableAppImage(image);
  return true;
}

/** True when `codesign -dv` output shows a Developer ID signature (not ad-hoc). */
export function isDeveloperIdSigned(codesignOutput: string): boolean {
  return /^Authority=Developer ID Application:/m.test(codesignOutput) && !/^Signature=adhoc$/m.test(codesignOutput);
}

/**
 * Whether the running macOS app is signed with a Developer ID, so
 * Squirrel.Mac will accept the next build. Reads `codesign -dv` of the app
 * bundle; any failure counts as unsigned (check only, download by hand).
 */
export function macSignedForUpdates(exePath: string, run: typeof execFile = execFile): Promise<boolean> {
  // macOS only, so POSIX paths: .../Meshly.app/Contents/MacOS/Meshly -> .../Meshly.app
  const bundle = path.posix.dirname(path.posix.dirname(path.posix.dirname(exePath)));
  return new Promise((resolve) => {
    // codesign writes its details to stderr.
    run("/usr/bin/codesign", ["-dv", "--verbose=2", bundle], (err, stdout, stderr) => resolve(!err && isDeveloperIdSigned(`${stdout}\n${stderr}`)));
  });
}

const PREVIEW: Record<string, { install?: InstallKind; status: Omit<UpdateStatus, "channel"> }> = {
  idle: { status: { state: "idle", version: null, checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: null } },
  off: { status: { state: "off", version: null, checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: null } },
  available: { status: { state: "available", canInstall: false, version: "1.1.0-beta.5", checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: null } },
  "available-installable": { status: { state: "available", canInstall: true, version: "1.1.0-beta.5", checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: null } },
  checking: { status: { state: "checking", version: null, checkedAt: null, progress: null, error: null } },
  downloading: { status: { state: "downloading", version: "0.6.1", checkedAt: "1970-01-01T00:00:00.000Z", progress: 0.42, error: null } },
  ready: { status: { state: "ready", version: "0.6.1", checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: null } },
  error: { status: { state: "error", version: null, checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: "Could not reach GitHub." } },
  deb: { install: "deb", status: { state: "unsupported", version: null, checkedAt: null, progress: null, error: null } },
  "deb-available": { install: "deb", status: { state: "available", canInstall: false, version: "1.1.0-beta.5", checkedAt: "1970-01-01T00:00:00.000Z", progress: null, error: null } },
  rpm: { install: "rpm", status: { state: "unsupported", version: null, checkedAt: null, progress: null, error: null } },
  portable: { install: "portable", status: { state: "unsupported", version: null, checkedAt: null, progress: null, error: null } },
};

/**
 * `MESH_UI_UPDATE_STATE` for headless screenshots (`pnpm ui:shot`): an update
 * state (`idle`, `off`, `checking`, `available`, `downloading`, `ready`, `error`) or an
 * install kind that cannot update (`deb`, `rpm`, `portable`). Only for
 * unpackaged headless runs; null otherwise, so a release build ignores it.
 */
export function previewUpdate(env: Readonly<Record<string, string | undefined>>, packaged: boolean, now: () => number = Date.now): { install?: InstallKind; status: Omit<UpdateStatus, "channel"> } | null {
  if (packaged || env.MESH_UI_HEADLESS !== "1") return null;
  const preview = env.MESH_UI_UPDATE_STATE ? PREVIEW[env.MESH_UI_UPDATE_STATE] : undefined;
  if (!preview) return null;
  // Checked 20 minutes before now, so the screenshot reads "checked 20 min ago".
  const checkedAt = preview.status.checkedAt ? new Date(now() - 20 * 60 * 1000).toISOString() : null;
  return { ...preview, status: { canInstall: preview.status.state !== "unsupported", ...preview.status, checkedAt } };
}

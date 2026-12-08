/**
 * The host actions the window's engine gets (`HostInfo.actions` in
 * src/core/spec.ts): the updater, the CLI installer, relaunching into
 * demo mode and showing the eero request log. Only the window has them; the CLI and MCP hosts get none, so
 * those commands answer "Only in the Meshly window." there.
 */

import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrowserWindow, Shell } from "electron";
import type { AppSettings, InstallKind, UpdateStatus } from "../core/model";
import type { HostActions } from "../core/spec";
import { createAmazonSignIn } from "./amazon-native-signin";
import { createCliInstaller } from "./cli-install";
import { createDemoSwitch, type DemoSwitchDeps } from "./demo-switch";
import { appImageCanUpdate, createUpdater, loadElectronUpdater, macSignedForUpdates, type Updater, type UpdaterDeps } from "./updater";
import { readAppImageTrust } from "./appimage-update";
import { ownAppImage } from "./install-kind";
import { releaseDownloadUrl } from "../shared/release";

export type HostActionDeps = {
  install: InstallKind;
  allowUpdates: boolean;
  exePath: string;
  env: Readonly<Record<string, string | undefined>>;
  resourcesPath?: string;
  quitAppImage?: (restart: boolean, target: string) => void;
  settings(): Promise<AppSettings>;
  beforeUpdateInstall?: UpdaterDeps["beforeInstall"];
  onInstallFailed?: UpdaterDeps["onInstallFailed"];
  /** The updater's status changed (the host broadcasts `update.changed`). */
  onUpdate(status: UpdateStatus): void;
  /** A fixed update status for headless screenshots (`previewUpdate`). */
  updatePreview?: UpdaterDeps["preview"];
  /** Electron's `app`, `process.argv` and `process.env` for the demo relaunch. */
  demoSwitch: DemoSwitchDeps;
  /** The eero request log's path and Electron's `shell`, to show it in the file manager. */
  requestLog: { path: string; shell: Pick<Shell, "showItemInFolder" | "openPath"> };
  /** Meshly version for the Amazon token-exchange User-Agent. */
  appVersion: string;
  platform: NodeJS.Platform;
  /**
   * Demo (and tests): resolve Amazon sign-in immediately with this token,
   * without opening a browser window.
   */
  amazonInstantToken?: string;
  /** Parent window for the Amazon sign-in modal. */
  amazonParent?: () => BrowserWindow | null;
};

export function createHostActions(d: HostActionDeps): HostActions & { update: Updater } {
  const imagePath = d.install === "appimage" ? ownAppImage(d.env, d.exePath) : null;
  const trust = imagePath && d.resourcesPath ? readAppImageTrust(d.resourcesPath) : Promise.resolve(null);
  let signed: Promise<boolean> | undefined;
  const selfInstall = async () => {
    if (d.install === "appimage") return Boolean(imagePath && d.quitAppImage && await appImageCanUpdate(imagePath, await trust));
    if (d.install === "mac") return signed ??= macSignedForUpdates(d.exePath);
    if (d.install !== "nsis" || !d.resourcesPath) return false;
    return signed ??= readFile(join(d.resourcesPath, "app-update.yml"), "utf8").then((config) =>
      /^publisherName:\r?\n[ \t]+-\s+\S|^publisherName:[ \t]+\S/m.test(config),
    );
  };
  return {
    update: createUpdater({
      install: d.install,
      feedConfigured: d.allowUpdates,
      settings: d.settings,
      onChange: d.onUpdate,
      load: async () => loadElectronUpdater(d.install, imagePath && d.quitAppImage ? { path: imagePath, trust: await trust, quit: d.quitAppImage } : undefined),
      beforeInstall: d.beforeUpdateInstall,
      onInstallFailed: d.onInstallFailed,
      downloadUrl: (version) => releaseDownloadUrl(d.install, d.platform, process.arch, version),
      selfInstall,
      preview: d.updatePreview ?? null,
    }),
    cli: createCliInstaller({ install: d.install, exePath: d.exePath, env: d.env }),
    relaunch: createDemoSwitch(d.demoSwitch),
    logs: {
      async showRequestLog() {
        const { path, shell } = d.requestLog;
        const exists = existsSync(path);
        if (exists) shell.showItemInFolder(path);
        else {
          mkdirSync(dirname(path), { recursive: true });
          await shell.openPath(dirname(path));
        }
        return { path, exists };
      },
    },
    amazon: createAmazonSignIn({
      appVersion: d.appVersion,
      platform: d.platform,
      ...(d.amazonInstantToken !== undefined ? { instantToken: d.amazonInstantToken } : {}),
      ...(d.amazonParent ? { parent: d.amazonParent } : {}),
    }),
  };
}

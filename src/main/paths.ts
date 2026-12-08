/**
 * Where the app keeps its files, per OS (docs/platform/cross-platform.md#paths).
 * Keep `<appData>/eero-network-app` across the Meshly rename so existing
 * preferences and history remain available. Use that directory unless a
 * throwaway dir is given with `--user-data-dir` or `MESH_UI_USER_DATA_DIR`,
 * which every automated run and screenshot uses.
 */

import path from "node:path";

export type PathInputs = {
  /** Electron's `app.getPath("appData")`. */
  appData: string;
  /** Value of the `--user-data-dir` switch, or "" when absent. */
  userDataSwitch: string;
  env: NodeJS.ProcessEnv;
};

export function resolveConfigDir({ appData, userDataSwitch, env }: PathInputs): string {
  const profile = path.join(appData, "eero-network-app");
  const override = userDataSwitch || env.MESH_UI_USER_DATA_DIR;
  if (!override) return profile;

  const candidate = path.resolve(override);
  const upstream = path.resolve(appData, "mesh-ui");
  const relative = path.relative(upstream.toLowerCase(), candidate.toLowerCase());
  // An override inherited from upstream must never select its default profile.
  if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))) return profile;
  return candidate;
}

/** Files inside the config dir. */
export function configPaths(configDir: string) {
  return {
    configDir,
    session: path.join(configDir, "session.json"),
    settings: path.join(configDir, "settings.json"),
    /** Main window size, position and maximized state (src/main/window-state.ts). */
    windowState: path.join(configDir, "window-state.json"),
    audit: path.join(configDir, "audit.jsonl"),
    logs: path.join(configDir, "logs"),
    /** Chromium profile data for the headless CLI, so it never fights the app's. */
    cliSessionData: path.join(configDir, "cli"),
  };
}

export type ConfigPaths = ReturnType<typeof configPaths>;

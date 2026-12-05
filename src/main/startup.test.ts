import { describe, expect, it } from "vitest";
import { autostartEntry, autostartFile, createStartup, HIDDEN_FLAG, type LoginItems, openedAtLogin, type StartupDeps } from "./startup";

function fakes(over: Partial<StartupDeps> = {}) {
  const files = new Map<string, string>();
  const calls: unknown[] = [];
  let openAtLogin = false;
  const login: LoginItems = {
    get: () => ({ openAtLogin }),
    set: (s) => {
      calls.push(s);
      openAtLogin = s.openAtLogin;
    },
  };
  const deps: StartupDeps = {
    platform: "linux",
    install: "appimage",
    exePath: "/tmp/.mount_mesh/eero-network-app",
    env: { APPIMAGE: "/home/alex/Apps/Eero Network App.AppImage" },
    home: "/home/alex",
    login,
    fs: {
      exists: (p) => files.has(p),
      read: (p) => files.get(p) ?? "",
      write: (p, t) => void files.set(p, t),
      remove: (p) => void files.delete(p),
    },
    ...over,
  };
  return { startup: createStartup(deps), files, calls };
}

const FILE = "/home/alex/.config/autostart/eero-network-app.desktop";

describe("start at login", () => {
  it("leaves the upstream XDG autostart entry alone", async () => {
    const { startup, files } = fakes();
    const upstream = "/home/alex/.config/autostart/mesh-ui.desktop";
    const original = "[Desktop Entry]\nExec=mesh-ui --hidden\n";
    files.set(upstream, original);
    expect((await startup.status()).enabled).toBe(false);
    await startup.set(true);
    expect(files.has(FILE)).toBe(true);
    await startup.set(false);
    expect(files.has(FILE)).toBe(false);
    expect(files.get(upstream)).toBe(original);
  });

  it("Linux: writes and removes an XDG autostart entry that starts the AppImage hidden", async () => {
    const { startup, files } = fakes();
    expect(await startup.status()).toEqual({ supported: true, enabled: false });
    expect(await startup.set(true)).toEqual({ supported: true, enabled: true });
    expect(files.get(FILE)).toContain(`Exec="/home/alex/Apps/Eero Network App.AppImage" ${HIDDEN_FLAG}`);
    expect(await startup.set(false)).toEqual({ supported: true, enabled: false });
    expect(files.has(FILE)).toBe(false);
  });

  it("Linux: an entry turned off in the desktop's startup settings reads as off", async () => {
    const { startup, files } = fakes();
    files.set(FILE, "[Desktop Entry]\nExec=eero-network-app\nX-GNOME-Autostart-enabled=false\n");
    expect((await startup.status()).enabled).toBe(false);
    files.set(FILE, "[Desktop Entry]\nExec=eero-network-app\nHidden=true\n");
    expect((await startup.status()).enabled).toBe(false);
  });

  it("Linux: follows XDG_CONFIG_HOME and quotes the installed binary", () => {
    expect(autostartFile({ XDG_CONFIG_HOME: "/data/cfg" }, "/home/alex")).toBe("/data/cfg/autostart/eero-network-app.desktop");
    expect(autostartFile({ XDG_CONFIG_HOME: "relative" }, "/home/alex")).toBe(FILE);
    expect(autostartEntry({ install: "deb", exePath: "/opt/Eero Network App/eero-network-app", env: {} })).toContain('Exec="/opt/Eero Network App/eero-network-app" --hidden');
  });

  it("Windows: a login item for this exe with --hidden", async () => {
    const { startup, calls } = fakes({ platform: "win32", install: "nsis", exePath: "C:\\Eero Network App\\Eero Network App.exe" });
    expect(await startup.set(true)).toEqual({ supported: true, enabled: true });
    expect(calls).toEqual([{ openAtLogin: true, path: "C:\\Eero Network App\\Eero Network App.exe", args: [HIDDEN_FLAG] }]);
  });

  it("macOS: a plain login item", async () => {
    const { startup, calls } = fakes({ platform: "darwin", install: "mac" });
    await startup.set(true);
    await startup.set(false);
    expect(calls).toEqual([{ openAtLogin: true }, { openAtLogin: false }]);
  });

  it("a development build is not supported and changes nothing", async () => {
    const { startup, files, calls } = fakes({ install: "dev" });
    expect(await startup.set(true)).toEqual({ supported: false, enabled: false });
    expect(files.size).toBe(0);
    expect(calls).toEqual([]);
  });

  it("knows a login launch", () => {
    const login = { get: () => ({ openAtLogin: true, wasOpenedAtLogin: true }) };
    expect(openedAtLogin("linux", ["eero-network-app", HIDDEN_FLAG], login)).toBe(true);
    expect(openedAtLogin("win32", ["Eero Network App.exe"], login)).toBe(false);
    expect(openedAtLogin("darwin", ["Eero Network App"], login)).toBe(true);
  });
});

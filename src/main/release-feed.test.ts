import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NsisUpdater } from "electron-updater";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureReleaseFeed } from "./updater";

const releasePath = "/jvaudio/eero-network-app/releases";
const stable = "2.0.0";
const beta = "2.1.0-beta.1";
const feed = `<feed>${[beta, stable].map((v) =>
  `<entry><link href="https://github.com${releasePath}/tag/v${v}"/><title>v${v}</title><content>Release notes</content></entry>`,
).join("")}</feed>`;

afterEach(() => vi.unstubAllEnvs());

describe("public fork update provider", () => {
  it.each([
    ["missing metadata", null, false, stable, "latest"],
    ["upstream metadata", "provider: github\nowner: pkkid\nrepo: mesh-ui\nprivate: true\n", true, beta, "beta"],
    ["different host metadata", "provider: github\nhost: elsewhere.invalid\nowner: other\nrepo: other\n", false, stable, "latest"],
  ] as const)("%s only checks the authorized fork", async (_name, metadata, allowPrerelease, version, channel) => {
    const dir = await mkdtemp(path.join(tmpdir(), "eero-update-feed-"));
    const appUpdateConfigPath = path.join(dir, "app-update.yml");
    try {
      if (metadata) await writeFile(appUpdateConfigPath, metadata);
      vi.stubEnv("GH_TOKEN", "synthetic-gh-token");
      vi.stubEnv("GITHUB_TOKEN", "synthetic-github-token");
      const app = {
        version: "1.1.0-beta.3",
        name: "Eero Network App",
        isPackaged: true,
        appUpdateConfigPath,
        userDataPath: dir,
        baseCachePath: dir,
        whenReady: async () => {},
        relaunch: () => {},
        quit: () => {},
        onQuit: () => {},
      };
      const updater = new NsisUpdater(null, app);
      updater.logger = null;
      updater.allowPrerelease = allowPrerelease;
      updater.autoDownload = false;
      const requests: string[] = [];
      // Supply only fixture responses to the real provider.
      Object.assign(updater, { httpExecutor: { request(options: { hostname: string; path: string; headers: Record<string, string> }) {
        const requestPath = options.path.split("?", 1)[0] ?? "";
        expect(options.hostname).toBe("github.com");
        expect(requestPath).toMatch(new RegExp(`^${releasePath}(?:[./]|$)`));
        expect(Object.keys(options.headers).map((key) => key.toLowerCase())).not.toContain("authorization");
        requests.push(requestPath);
        if (requestPath === `${releasePath}.atom`) return Promise.resolve(feed);
        if (requestPath === `${releasePath}/latest`) return Promise.resolve(JSON.stringify({ tag_name: `v${stable}` }));
        return Promise.resolve(`version: ${version}\nfiles: []\n`);
      } } });
      configureReleaseFeed(updater);
      const result = await updater.checkForUpdates();
      expect(result?.updateInfo.version).toBe(version);
      const metadataRequest = requests.at(-1);
      expect(metadataRequest).toMatch(new RegExp(`^${releasePath}/download/v${version}/${channel}(?:-[a-z0-9]+)*\\.yml$`));
      expect(requests.includes(`${releasePath}/latest`)).toBe(!allowPrerelease);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

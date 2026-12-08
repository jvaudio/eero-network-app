/**
 * The release workflow (docs/platform/build-and-release.md#ci):
 * scripts/checksums.mjs and scripts/release-notes.mjs run for real on temp
 * files and the M5 review, and .github/workflows/release.yml gets a text
 * check of its triggers, publish flags, secrets and permissions. The
 * workflow itself runs on request and defaults to keeping packages on the runners.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8").replace(/\r\n/g, "\n");

function node(script: string, args: string[]) {
  const r = spawnSync(process.execPath, [join(root, script), ...args], { cwd: root, encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("scripts/checksums.mjs", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mesh-ui-M6.4-sums-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes sorted `sha256  name` lines for every file in the folder", () => {
    const files: Record<string, string> = {
      "mesh-ui_0.6.0_amd64.deb": "deb bytes",
      "Mesh-UI-0.6.0-universal.dmg": "dmg bytes",
      "latest-mac.yml": "version: 0.6.0\n",
      "Mesh-UI-Setup-0.6.0-x64.exe": "",
      "SHA256SUMS.txt": "stale, replaced",
    };
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    mkdirSync(join(dir, "win-unpacked"));
    writeFileSync(join(dir, "win-unpacked", "Mesh UI.exe"), "nested, skipped");

    const r = node("scripts/checksums.mjs", [dir]);
    expect(r.code).toBe(0);
    const written = readFileSync(join(dir, "SHA256SUMS.txt"), "utf8");
    expect(r.stdout).toBe(written);

    const names = Object.keys(files).filter((n) => n !== "SHA256SUMS.txt").sort((a, b) => (a < b ? -1 : 1));
    const expected = names.map((n) => `${createHash("sha256").update(files[n] ?? "").digest("hex")}  ${n}\n`).join("");
    expect(written).toBe(expected);
    for (const line of written.trimEnd().split("\n")) expect(line).toMatch(/^[0-9a-f]{64}  \S/);
  });

  it("fails on an empty folder and without an argument", () => {
    expect(node("scripts/checksums.mjs", [dir]).code).toBe(1);
    expect(node("scripts/checksums.mjs", []).code).toBe(2);
  });
});

describe("scripts/release-notes.mjs", () => {
  it("prints only section 4 of the M5 review plus the fixed lines", () => {
    const r = node("scripts/release-notes.mjs", ["docs/reviews/M5.md"]);
    expect(r.code).toBe(0);

    const review = read("docs/reviews/M5.md");
    const start = review.indexOf("## 4. What changed for a user\n");
    const end = review.indexOf("\n## 5.", start);
    expect(start).toBeGreaterThan(-1);
    const body = review.slice(start, end).replace("## 4. What changed for a user\n", "").trim();

    const [notes, fixed] = r.stdout.split("\n## Downloads\n");
    expect(notes).toBe(`## What changed\n\n${body}\n`);
    // Nothing from the other sections.
    for (const heading of ["## 1.", "## 2.", "## 3.", "## 5.", "## 6.", "## Manual checks"]) expect(r.stdout).not.toContain(heading);
    expect(fixed).toContain("macOS** builds are not signed or notarized yet");
    expect(fixed).toContain("System\n  Settings > Privacy & Security** and click **Open Anyway**");
    expect(fixed).toContain('`xattr -d com.apple.quarantine "/Applications/Meshly.app"`');
    expect(fixed).toContain("Windows** builds are not signed yet");
    expect(fixed).toContain("More info");
    expect(fixed).toContain("SHA256SUMS.txt");
    expect(fixed).toContain("sha256sum -c SHA256SUMS.txt");
  });

  it("defaults to the highest-numbered review", () => {
    const r = node("scripts/release-notes.mjs", []);
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("## What changed\n\n")).toBe(true);
  });

  it("fails on a review with no section 4", () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-ui-M6.4-notes-"));
    try {
      const file = join(dir, "M9.md");
      writeFileSync(file, "# M9 review\n\n## 3. Acceptance\n\nok\n");
      const r = node("scripts/release-notes.mjs", [file]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("What changed for a user");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe(".github/workflows/release.yml", () => {
  const yml = read(".github/workflows/release.yml");
  const lines = yml.split("\n").filter((l) => !/^\s*#/.test(l));

  /** The lines of a top-level key's block, up to the next top-level key. */
  function topBlock(key: string): string[] {
    const start = lines.findIndex((l) => l === `${key}:`);
    expect(start, `top-level ${key}:`).toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
    return lines.slice(start + 1, end === -1 ? lines.length : end).filter((l) => l.trim() !== "");
  }

  /** Each job's lines, keyed by job id. */
  function jobs(): Record<string, string> {
    const out: Record<string, string> = {};
    let id = "";
    for (const l of topBlock("jobs")) {
      const m = /^ {2}([\w-]+):\s*$/.exec(l);
      if (m) id = m[1] ?? "";
      else if (id) out[id] = `${out[id] ?? ""}${l}\n`;
    }
    return out;
  }

  it("builds release branches or manual runs with read-only repository access", () => {
    const on = topBlock("on");
    expect(on.filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim())).toEqual(["push:", "workflow_dispatch:"]);
    expect(on.join("\n")).toContain('branches: ["release/**"]');
    expect(on.join("\n")).toMatch(/upload_artifacts:[\s\S]*type: boolean[\s\S]*default: false/);
    expect(topBlock("permissions").map((line) => line.trim())).toEqual(["contents: read"]);
    expect(topBlock("env").map((line) => line.trim())).toContain('MESH_UI_HEADLESS: "1"');
    const code = lines.join("\n");
    expect(code).not.toMatch(/contents: write|gh release|actions\/download-artifact|pkkid\/mesh-ui/);
    expect(code.match(/actions\/upload-artifact@v\d+\n\s+if: \(github\.event_name == 'push' \|\| inputs\.upload_artifacts\) && github\.repository == 'jvaudio\/eero-network-app'/g)).toHaveLength(3);
    expect(jobs().linux).toMatch(/EERO_RELEASE_REPOSITORY: jvaudio\/eero-network-app\n\s+run: node scripts\/appimage-update-info.mjs dist/);
    expect(code.match(/persist-credentials: false/g)).toHaveLength(4);
  });

  it("covers the release package platform and architecture matrix", () => {
    const j = jobs();
    expect(Object.keys(j)).toEqual(["mac", "win", "win-arm64", "linux"]);
    expect(j.mac).toMatch(/name: mac \(universal\)/);
    expect(j.win).toMatch(/name: win \(x64, arm64\)/);
    expect(j.linux).toMatch(/arch: x64\n\s+runner: ubuntu-latest/);
    expect(j.linux).toMatch(/arch: arm64\n\s+runner: ubuntu-24\.04-arm/);
  });

  it("builds with --publish never everywhere", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    for (const s of ["dist", "dist:dir"]) expect(pkg.scripts[s]).toMatch(/electron-builder@[\d.]+ .*--publish never/);
    const builds = lines.filter((l) => /run: pnpm dist(:dir)?\b(?!:)/.test(l));
    expect(builds.length).toBe(7);
    for (const l of builds) expect(l).not.toMatch(/--publish/);
    // No direct electron-builder call could publish on its own.
    const code = lines.join("\n");
    expect(code).not.toMatch(/electron-builder/);
    expect(code).not.toMatch(/--publish (always|onTag|onTagOrDraft)/);
  });

  it("uses no secrets or environments: macOS and Windows ship unsigned for now", () => {
    const j = jobs();
    for (const id of Object.keys(j)) {
      expect(j[id], id).not.toMatch(/environment:/);
      expect(j[id], id).not.toMatch(/secrets\./);
    }
    // Comments may describe the later plan; code never names a signing secret.
    const code = lines.join("\n");
    expect(code).not.toMatch(/secrets\./);
    for (const s of ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_ID"]) {
      expect(code).not.toContain(s);
    }
    expect(yml).not.toMatch(/pull_request/);
  });

  it("builds the mac app ad-hoc signed, with no keychain discovery and no notarization", () => {
    const j = jobs();
    // A job-level env, so dist:dir and dist both skip keychain discovery.
    expect(j.mac).toMatch(/^ {4}env:\n {6}CSC_IDENTITY_AUTO_DISCOVERY: "false"$/m);
    expect(j.mac).not.toMatch(/notar/i);

    const builder = read("electron-builder.yml");
    const mac = builder.slice(builder.indexOf("\nmac:\n"), builder.indexOf("\ndmg:\n"));
    const macCode = mac.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(macCode).toMatch(/^ {2}identity: "-"$/m);
    expect(macCode).toMatch(/^ {2}notarize: false$/m);
    // Ad-hoc signing with the hardened runtime breaks library validation.
    expect(macCode).toMatch(/^ {2}hardenedRuntime: false$/m);
    expect(builder).not.toMatch(/^\s*notarize: true/m);
  });

  it("runs packaged and synthetic desktop smoke checks on every package job", () => {
    const j = jobs();
    for (const id of Object.keys(j)) {
      const steps = j[id] ?? "";
      const dir = steps.search(/run: pnpm dist:dir/);
      const smoke = steps.indexOf("run: pnpm dist:smoke");
      const shot = steps.search(/run: pnpm ui:shot --route ('#\/overview'|overview) /);
      expect(dir, id).toBeGreaterThan(-1);
      expect(smoke, id).toBeGreaterThan(dir);
      expect(shot, id).toBeGreaterThan(smoke);
    }
    for (const id of ["mac", "win", "linux"]) expect(j[id], id).toMatch(/^ {6}- run: pnpm dist$/m);
    expect(j.linux).toContain("run: pnpm test:keychainless");
  });

  it("runs only unpacked ARM64 package smoke on the native Windows runner", () => {
    const arm = jobs()["win-arm64"] ?? "";
    expect(arm).toMatch(/^ {4}name: win-arm64$/m);
    expect(arm).toMatch(/^ {4}runs-on: windows-11-arm$/m);
    expect(arm).toMatch(/version: 12\.18\.0\n[\s\S]*node-version: 24\n\s+architecture: arm64\n\s+cache: pnpm/);
    expect([...arm.matchAll(/^ {6}- run: (.*)$/gm)].map((step) => step[1])).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm dist:dir --arm64",
      "pnpm dist:smoke",
      "pnpm ui:shot --route overview --out ui-shot-win-arm64.png",
    ]);
    expect(arm).not.toContain("actions/upload-artifact");
  });

  it("checks integration changes on all three desktop platforms", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/pull_request:\n\s+branches: \[eero\/integration\]/);
    expect(ci).toMatch(/push:\n\s+branches: \[eero\/integration\]/);
    expect(ci).toContain("os: [ubuntu-latest, macos-latest, windows-latest]");
    expect(ci).toContain("persist-credentials: false");
    for (const step of ["typecheck", "test", "build"]) expect(ci).toContain(`run: pnpm ${step}`);
  });

  it("builds the Windows installers with a short pnpm cache path (makensis MAX_PATH)", () => {
    expect(jobs().win).toMatch(/run: pnpm dist\n\s+env:\n\s+pnpm_config_cache_dir: \$\{\{ runner\.temp \}\}\\pc/);
  });

  it("pins actions like ci.yml", () => {
    const ci = read(".github/workflows/ci.yml");
    const uses = (text: string) => [...text.matchAll(/uses: ([^\s]+)/g)].map((m) => m[1] ?? "");
    for (const u of uses(yml)) expect(u).toMatch(/^[\w-]+\/[\w-]+@v\d+$/);
    const ciUses = new Set(uses(ci));
    for (const u of uses(yml)) {
      const name = u.split("@")[0];
      const inCi = [...ciUses].find((c) => c.startsWith(`${name}@`));
      if (inCi) expect(u).toBe(inCi);
    }
  });
});

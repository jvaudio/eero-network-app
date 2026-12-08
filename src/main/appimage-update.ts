import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, copyFile, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { AppImageUpdater } from "electron-updater";
import { RELEASES_URL } from "../shared/release";

const KEY_FILE = "meshly-update-public.pem";

export async function readAppImageTrust(resources: string): Promise<KeyObject | null> {
  try {
    const key = createPublicKey(await readFile(path.join(resources, KEY_FILE)));
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

export async function writableAppImage(image: string): Promise<string> {
  if (!path.isAbsolute(image)) throw new Error("The current AppImage path is invalid.");
  const target = await realpath(image);
  if (!(await stat(target)).isFile()) throw new Error("The current AppImage is unavailable.");
  await access(path.dirname(target), constants.W_OK);
  return target;
}

type Manifest = { version: string; asset: string; sha512: string };

export async function verifyAppImage(file: string, payload: string, signature: string, key: KeyObject, expected: Pick<Manifest, "version" | "asset">): Promise<Manifest> {
  if (!verify(null, Buffer.from(payload), key, Buffer.from(signature.trim(), "base64"))) {
    throw new Error("The AppImage update signature could not be verified.");
  }
  const manifest = JSON.parse(payload) as Partial<Manifest> | null;
  if (!manifest || manifest.version !== expected.version || manifest.asset !== expected.asset || typeof manifest.sha512 !== "string") {
    throw new Error("The signed update does not match this version and architecture.");
  }
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("base64") !== manifest.sha512) throw new Error("The AppImage checksum could not be verified.");
  return { ...expected, sha512: manifest.sha512 };
}

/** Copy on the destination filesystem and rename only after verification succeeds. */
export async function replaceAppImage(image: string, artifact: string, verifyCopy: (file: string) => Promise<unknown>): Promise<void> {
  const target = await writableAppImage(image);
  const staged = path.join(path.dirname(target), `.meshly-update-${randomUUID()}`);
  try {
    await copyFile(artifact, staged, constants.COPYFILE_EXCL);
    await verifyCopy(staged);
    await chmod(staged, (await stat(target)).mode & 0o777);
    const handle = await open(staged, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staged, target);
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

/** Uses electron-updater to find and download the replacement. Owns the verified install. */
export function appImageBackend(updater: AppImageUpdater, image: string, key: KeyObject | null, quit: (restart: boolean, target: string) => void) {
  const download = updater.downloadUpdate.bind(updater);
  let version = "";
  let staged: { file: string; verifyCopy(file: string): Promise<Manifest> } | undefined;
  updater.on("update-available", (info) => { version = info.version; staged = undefined; });
  updater.on("update-not-available", () => { staged = undefined; });
  return {
    async downloadUpdate() {
      if (!key) throw new Error("This copy does not have an AppImage update signing key.");
      const expected = { version, asset: `Meshly-${version}-${process.arch === "x64" ? "x86_64" : process.arch}.AppImage` };
      const base = `${RELEASES_URL}/download/v${encodeURIComponent(version)}/${encodeURIComponent(expected.asset)}`;
      const response = await fetch(`${base}.sig.json`, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error("This release has no signed AppImage update.");
      const { payload, signature } = await response.json() as { payload?: unknown; signature?: unknown };
      if (typeof payload !== "string" || typeof signature !== "string") throw new Error("The AppImage update signature could not be read.");
      const files = await download();
      const file = files.find((candidate) => candidate.endsWith(".AppImage"));
      if (!file) throw new Error("The AppImage update was not downloaded.");
      const verifyCopy = (copy: string) => verifyAppImage(copy, payload, signature, key, expected);
      await verifyCopy(file);
      staged = { file, verifyCopy };
      return files;
    },
    async quitAndInstall(_silent?: boolean, restart = false) {
      if (!staged) throw new Error("No verified AppImage update is ready.");
      const target = await writableAppImage(image);
      await replaceAppImage(target, staged.file, staged.verifyCopy);
      quit(restart, target);
    },
  };
}

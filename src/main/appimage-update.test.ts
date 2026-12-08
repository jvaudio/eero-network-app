import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { replaceAppImage, verifyAppImage } from "./appimage-update";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "meshly-appimage-update-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("verifies the signed replacement, leaves the old data intact on failure and preserves launchers", async () => {
  const target = path.join(dir, "Meshly.AppImage");
  const replacement = path.join(dir, "download.AppImage");
  const link = path.join(dir, "launcher.AppImage");
  await writeFile(target, "old");
  await chmod(target, 0o755);
  await symlink(target, link);
  await writeFile(replacement, "new");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const expected = { version: "1.2.0", asset: "Meshly-1.2.0-arm64.AppImage" };
  const payload = JSON.stringify({ ...expected, sha512: createHash("sha512").update("new").digest("base64") });
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  const verify = (file: string) => verifyAppImage(file, payload, signature, publicKey, expected);
  await writeFile(replacement, "tampered");
  await expect(replaceAppImage(link, replacement, verify)).rejects.toThrow("checksum");
  expect(await readFile(target, "utf8")).toBe("old");
  expect(await readdir(dir)).toHaveLength(3);
  await writeFile(replacement, "new");
  await expect(verifyAppImage(replacement, payload, signature, publicKey, { ...expected, asset: "wrong architecture" })).rejects.toThrow("architecture");
  await expect(verifyAppImage(replacement, payload, "invalid", publicKey, expected)).rejects.toThrow("signature");
  await replaceAppImage(link, replacement, verify);
  expect(await readFile(link, "utf8")).toBe("new");
  expect((await stat(target)).mode & 0o777).toBe(0o755);
});

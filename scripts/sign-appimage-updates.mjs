#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const [dir, publicKeyPath] = process.argv.slice(2);
const encodedKey = process.env.MESHLY_APPIMAGE_SIGNING_KEY;
if (!dir || !publicKeyPath || !encodedKey) throw new Error("Pass the package directory and public PEM path, with MESHLY_APPIMAGE_SIGNING_KEY set.");
const key = createPrivateKey(Buffer.from(encodedKey, "base64"));
const trusted = createPublicKey(await readFile(publicKeyPath));
const derived = createPublicKey(key).export({ format: "der", type: "spki" });
const expected = trusted.export({ format: "der", type: "spki" });
if (key.asymmetricKeyType !== "ed25519" || expected.length !== derived.length || !timingSafeEqual(expected, derived)) {
  throw new Error("The AppImage signing key does not match the embedded Ed25519 public key.");
}

const entries = (await readdir(dir)).filter((name) => /^Meshly-.+-(arm64|x86_64)\.AppImage$/.test(name));
if (!entries.length) throw new Error("No supported Meshly AppImages were built.");
for (const asset of entries) {
  const version = asset.replace(/^Meshly-/, "").replace(/-(arm64|x86_64)\.AppImage$/, "");
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path.join(dir, asset))) hash.update(chunk);
  const payload = JSON.stringify({ version, asset, sha512: hash.digest("base64") });
  const signature = sign(null, Buffer.from(payload), key).toString("base64");
  await writeFile(path.join(dir, `${asset}.sig.json`), JSON.stringify({ payload, signature }) + "\n");
}

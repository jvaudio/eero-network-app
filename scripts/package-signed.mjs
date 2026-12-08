#!/usr/bin/env node
/** Build signed artifacts without publishing them. Signing credentials belong in the environment. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const osTarget = process.platform;
const appImagePublic = process.env.MESHLY_APPIMAGE_PUBLIC_KEY;
const publisher = process.env.MESHLY_WINDOWS_PUBLISHER_NAME?.trim();
const macIdentity = process.env.MESHLY_MAC_SIGNING_IDENTITY;
const windowsIdentity = process.env.MESHLY_WINDOWS_CERTIFICATE_SUBJECT_NAME;
if (osTarget === "darwin" && !process.env.CSC_LINK && !macIdentity) throw new Error("Configure a Developer ID Application certificate or keychain identity.");
if (osTarget === "win32" && (!publisher || !(process.env.WIN_CSC_LINK || process.env.CSC_LINK || windowsIdentity || process.env.AZURE_TENANT_ID))) {
  throw new Error("Configure Windows signing and MESHLY_WINDOWS_PUBLISHER_NAME.");
}
if (osTarget === "linux" && (!appImagePublic || !process.env.MESHLY_APPIMAGE_SIGNING_KEY)) throw new Error("Configure the AppImage Ed25519 signing pair.");

const override = { extends: path.resolve("electron-builder.yml") };
if (osTarget === "darwin") {
  override.forceCodeSigning = true;
  override.mac = { identity: macIdentity ?? null, hardenedRuntime: true, notarize: true };
  const notarizationConfigured = (process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER)
    || (process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID)
    || (process.env.APPLE_KEYCHAIN && process.env.APPLE_KEYCHAIN_PROFILE);
  if (!notarizationConfigured) throw new Error("Configure Apple notarization credentials.");
}
if (osTarget === "win32") {
  override.forceCodeSigning = true;
  override.win = { signtoolOptions: { publisherName: [publisher], ...(windowsIdentity ? { certificateSubjectName: windowsIdentity } : {}) } };
  if (process.env.AZURE_TENANT_ID) {
    const { MESHLY_AZURE_SIGNING_ENDPOINT: endpoint, MESHLY_AZURE_SIGNING_ACCOUNT: codeSigningAccountName,
      MESHLY_AZURE_SIGNING_PROFILE: certificateProfileName } = process.env;
    if (!endpoint || !codeSigningAccountName || !certificateProfileName) throw new Error("Configure the Windows signing service endpoint, account and profile.");
    override.win = { azureSignOptions: { publisherName: publisher, endpoint, codeSigningAccountName, certificateProfileName } };
  }
}
function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { env, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with code ${result.status}`);
}
// Keep the temporary config path relative so Windows cmd can invoke pnpm
// even when the workspace lives in a path with spaces.
const scratch = mkdtempSync(".meshly-signing-");
const configPath = path.join(scratch, "builder.json");
const publicKeyPath = path.join(scratch, "meshly-update-public.pem");
try {
  if (osTarget === "linux") {
    writeFileSync(publicKeyPath, Buffer.from(appImagePublic, "base64"));
    override.linux = { extraResources: [
      { from: "build/linux/meshly", to: "bin/meshly" },
      { from: path.resolve(publicKeyPath), to: "meshly-update-public.pem" },
    ] };
  }
  writeFileSync(configPath, JSON.stringify(override));
  run("pnpm", ["build"]);
  const archArgs = osTarget === "darwin" ? ["--universal"] : osTarget === "win32" ? ["--x64", "--arm64"] : [];
  run("pnpm", ["dlx", "electron-builder@26.18.0", "--config", configPath, "--publish", "never", ...archArgs]);
  if (osTarget === "linux") {
    run(process.execPath, ["scripts/appimage-update-info.mjs", "dist"], { ...process.env, EERO_RELEASE_REPOSITORY: "jvaudio/eero-network-app" });
    run(process.execPath, ["scripts/sign-appimage-updates.mjs", "dist", publicKeyPath]);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

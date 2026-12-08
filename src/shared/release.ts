export const RELEASE_OWNER = "jvaudio";
export const RELEASE_REPO = "eero-network-app";
export const FORK_URL = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}`;
export const RELEASES_URL = `${FORK_URL}/releases`;

export function releaseUrl(version: string | null): string {
  return version ? `${RELEASES_URL}/tag/v${encodeURIComponent(version)}` : RELEASES_URL;
}
import type { InstallKind } from "../core/model";


export function releaseDownloadUrl(install: InstallKind, platform: NodeJS.Platform, arch: string, version: string): string | undefined {
  const v = encodeURIComponent(version);
  const linuxArch = arch === "x64" ? "x86_64" : arch;
  const name = install === "mac" ? `Meshly-${v}-universal.dmg`
    : install === "nsis" && (arch === "x64" || arch === "arm64") ? `Meshly-Setup-${v}-${arch}.exe`
    : install === "portable" && platform === "win32" && (arch === "x64" || arch === "arm64") ? `Meshly-${v}-${arch}-portable.zip`
    : install === "deb" && (arch === "x64" || arch === "arm64") ? `meshly_${v}_${arch === "x64" ? "amd64" : arch}.deb`
    : install === "rpm" && (arch === "x64" || arch === "arm64") ? `meshly-${v}.${arch === "arm64" ? "aarch64" : linuxArch}.rpm`
    : install === "appimage" && (arch === "x64" || arch === "arm64") ? `Meshly-${v}-${linuxArch}.AppImage`
    : null;
  if (name) return `${RELEASES_URL}/download/v${v}/${name}`;
}

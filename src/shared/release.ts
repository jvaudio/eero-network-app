export const RELEASE_OWNER = "jvaudio";
export const RELEASE_REPO = "eero-network-app";
export const FORK_URL = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}`;
export const RELEASES_URL = `${FORK_URL}/releases`;

export function releaseUrl(version: string | null): string {
  return version ? `${RELEASES_URL}/tag/v${encodeURIComponent(version)}` : RELEASES_URL;
}

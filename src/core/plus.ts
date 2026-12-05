import type { NetworkCapabilities } from "./capabilities";

type Setting = "advancedSecurity" | "adBlocking" | "ddns" | "backupInternet";
export type PlusNetworkStatus = NetworkCapabilities & {
  /** null means unavailable or unreported. Backup is configuration only. */
  settings: Record<Setting, boolean | null>;
};

export const PLUS_CATEGORIES = [
  "adult", "illegal", "violent",
] as const;
export type PlusCategory = (typeof PLUS_CATEGORIES)[number];
export type PlusDomainList = "allow" | "block";
export type PlusProfilePolicy = {
  categories: PlusCategory[];
  allow: string[];
  block: string[];
};

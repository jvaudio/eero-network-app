import type { NetworkCapabilities } from "./capabilities";
import type { Id, Iso, WirelessBand } from "./model";

type Setting = "advancedSecurity" | "adBlocking" | "ddns" | "backupInternet";
export type PlusNetworkStatus = NetworkCapabilities & {
  /** null means unavailable or unreported. Backup is configuration only. */
  settings: Record<Setting, boolean | null>;
};

export type RadioHistoryHours = 6 | 24;
export type RadioBusySample = { at: number; busy: number };
export type RadioHistoryFeed = {
  eeroId: Id;
  location: string | null;
  band: WirelessBand;
  radio: "low" | "high" | null;
  channel: number | null;
  samples: RadioBusySample[];
};
export type RadioHistory = {
  networkId: Id;
  source: "provider" | "demo";
  timezone: string | null;
  hours: RadioHistoryHours;
  from: Iso;
  to: Iso;
  intervalMinutes: number;
  radios: {
    eeroId: Id;
    location: string | null;
    band: WirelessBand;
    radio: RadioHistoryFeed["radio"];
    channels: number[];
    averageBusy: number;
    peakBusy: number;
    /** By interval, earliest first. null means eero supplied no valid sample. */
    busy: (number | null)[];
  }[];
};

/** Stable command IDs, independent of the provider’s field names. */
export const PLUS_CATEGORY_LABELS = {
  adult: "Adult content",
  illegal: "Illegal content",
  violent: "Violent content",
  shopping: "Shopping",
  social: "Social media",
  messaging: "Chat and messaging",
  streaming: "Streaming",
  gaming: "Gaming",
  safe_search: "SafeSearch",
  youtube_restricted: "YouTube Restricted Mode",
} as const;
export type PlusCategory = keyof typeof PLUS_CATEGORY_LABELS;
export const PLUS_CATEGORIES = Object.keys(PLUS_CATEGORY_LABELS) as PlusCategory[];
export type PlusDomainList = "allow" | "block";
export const PLUS_DOMAIN_MAX_TEXT_LENGTH = 256_000;
export const PLUS_DOMAIN_BATCH_SIZE = 50;
export type PlusProfilePolicy = {
  categories: PlusCategory[];
  allow: string[];
  block: string[];
};
export type PlusProfileFeature = "contentFilters" | "domainLists";
export type PlusProfileCapabilities = Pick<NetworkCapabilities["features"], PlusProfileFeature>;
export type PlusProfileRead = { categories: PlusCategory[] | null; lists: Pick<PlusProfilePolicy, "allow" | "block"> | null };

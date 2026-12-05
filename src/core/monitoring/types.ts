/** All timestamps are epoch milliseconds. Observation intervals are half-open. */
import type { Band } from "../model";

export type MonitoringValue = null | boolean | number | string | MonitoringValue[] | { [key: string]: MonitoringValue };
export type MonitoringData = { [key: string]: MonitoringValue };

export type MonitoringSource = {
  kind: "eero-cloud" | "host" | "demo" | "fake" | "local";
  /** Stable, non-secret vantage identifier for a probe, when known. */
  viewpoint?: string;
};

export type MonitoringFreshness =
  | { state: "current"; expiresAt: number }
  | { state: "stale"; expiresAt: number }
  | { state: "unavailable"; reason: string }
  | { state: "historical" };

export type MonitoringObservation = {
  id: string;
  kind: string;
  observedAt: number;
  collectedAt: number;
  source: MonitoringSource;
  freshness: MonitoringFreshness;
  data: MonitoringData;
};

export const DEVICE_ASSOCIATION_FEED = "device-association";

export type DeviceAssociation = { deviceId: string } & (
  | { inventory: "absent"; connected: null; eeroId: null; band: null; rssiDbm: null; rxMbps: null; txMbps: null }
  | { inventory: "observed"; connected: boolean; eeroId: string | null; band: Band | null; rssiDbm: number | null; rxMbps: number | null; txMbps: number | null }
);

/** Covers the exact watched-device scope of a single successful cached inventory read. */
export type DeviceAssociationObservation = Omit<MonitoringObservation, "kind" | "data"> & {
  kind: typeof DEVICE_ASSOCIATION_FEED;
  data: { scope: "watched"; devices: DeviceAssociation[] };
};

export type MonitoringGapReason = "sleep" | "shutdown" | "restart" | "collector-delay" | "source-unavailable" | "disabled";

export type MonitoringPartition = {
  observations: MonitoringObservation[];
  preferences: MonitoringData;
};

export type MonitoringStore = {
  read(networkId: string): Promise<MonitoringPartition>;
  readPreferences?(networkId: string): Promise<MonitoringData>;
  /** Read policy inside a synchronous final commit guard. */
  readPreferencesNow?(networkId: string): MonitoringData;
  enabledNetworkIds?(): Promise<string[]>;
  tryCollectorLease?(owner: string, durationMs: number): Promise<boolean>;
  releaseCollectorLease?(owner: string): Promise<void>;
  /** A synchronous mutation serialized within this store. A thrown mutation has no effect. */
  update(networkId: string, mutate: (partition: MonitoringPartition) => void): Promise<MonitoringPartition>;
  clearHistory(networkId: string): Promise<void>;
};

export type MonitoringClock = {
  now(): number;
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

export const systemMonitoringClock: MonitoringClock = {
  now: Date.now,
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer),
};

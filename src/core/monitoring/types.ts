/** All timestamps are epoch milliseconds. Observation intervals are half-open. */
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

export type MonitoringGapReason = "sleep" | "shutdown" | "restart" | "collector-delay" | "source-unavailable" | "disabled";

export type MonitoringPartition = {
  observations: MonitoringObservation[];
  preferences: MonitoringData;
};

export type MonitoringStore = {
  read(networkId: string): Promise<MonitoringPartition>;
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

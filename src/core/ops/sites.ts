export interface SiteDescriptor {
  id: string;
  name: string;
}

export interface SiteHealthDetail {
  id: string;
  label: string;
  deviceId?: string;
  at?: number;
}

export type SiteProviderHealth = {
  provider: "unifi";
  health: SiteHealthReading["health"];
  observedAt: number | null;
};

export interface SiteHealthReading {
  health: "healthy" | "degraded" | "offline" | "unknown";
  /** Source poll time for a cached collector reading. Omit for a just-completed direct read. */
  observedAt?: number;
  /** Independent upstream provider evidence when a scoped sidecar is configured. */
  upstream?: SiteProviderHealth | null;
  firmware: string | null;
  recentIncidents: readonly SiteHealthDetail[] | null;
  problems: readonly SiteHealthDetail[] | null;
}

export interface SiteHealthSummary extends SiteDescriptor, SiteHealthReading {
  /** Unix epoch in milliseconds, or null if the site has never returned a reading. */
  lastSuccessfulPoll: number | null;
  freshness: "pending" | "current" | "stale" | "unavailable";
}

export class SiteAccessRevoked extends Error {}

export interface SiteHealthSchedulerOptions {
  concurrency: number;
  deadlineMs: number;
  staleAfterMs: number;
  /** The reader should promptly release underlying resources when aborted. */
  read: (siteId: string, signal: AbortSignal) => Promise<SiteHealthReading>;
  now?: () => number;
}

interface SiteState {
  descriptor: SiteDescriptor;
  reading?: SiteHealthReading;
  lastSuccessfulPoll: number | null;
  lastPollFailed: boolean;
  accessRevoked?: boolean;
  job?: PollJob;
}

interface PollJob {
  site: SiteState;
  controller: AbortController;
  done: Promise<void>;
  finish: () => void;
}

const missing: SiteHealthReading = {
  health: "unknown",
  firmware: null,
  recentIncidents: null,
  problems: null,
};

function copyReading(reading: SiteHealthReading): SiteHealthReading {
  const upstream = reading.upstream;
  return {
    health: reading.health,
    ...(upstream === undefined ? {} : {
      upstream: upstream && { provider: upstream.provider, health: upstream.health, observedAt: upstream.observedAt },
    }),
    firmware: reading.firmware,
    recentIncidents: reading.recentIncidents?.map(({ id, label, deviceId, at }) => ({ id, label, deviceId, at })) ?? null,
    problems: reading.problems?.map(({ id, label, deviceId, at }) => ({ id, label, deviceId, at })) ?? null,
  };
}

/** The host supplies the authorized site list for this scheduler's session. */
export class SiteHealthScheduler {
  private readonly sites = new Map<string, SiteState>();
  private queue: PollJob[] = [];
  private active = 0;
  private readonly now: () => number;

  constructor(private readonly options: Readonly<SiteHealthSchedulerOptions>) {
    if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
      throw new RangeError("Site poll concurrency must be a positive integer");
    }
    if (!Number.isInteger(options.deadlineMs) || options.deadlineMs < 1 || options.deadlineMs > 2_147_483_647) {
      throw new RangeError("Site poll deadline must be a positive timer interval");
    }
    if (!Number.isFinite(options.staleAfterMs) || options.staleAfterMs < 1) {
      throw new RangeError("Site freshness interval must be positive and finite");
    }
    this.now = options.now ?? Date.now;
  }

  setAuthorizedSites(descriptors: readonly SiteDescriptor[]): void {
    const authorized = new Map(descriptors.map(({ id, name }) => [id, { id, name }]));
    const revokedJobs: PollJob[] = [];
    for (const [id, site] of this.sites) {
      if (authorized.has(id)) continue;
      this.sites.delete(id);
      if (site.job) revokedJobs.push(site.job);
    }
    this.queue = this.queue.filter(({ site }) => this.sites.get(site.descriptor.id) === site);

    for (const [id, descriptor] of authorized) {
      const site = this.sites.get(id);
      if (site) {
        site.descriptor = descriptor;
      } else {
        this.sites.set(id, { descriptor, lastSuccessfulPoll: null, lastPollFailed: false });
      }
    }
    for (const job of revokedJobs) {
      job.controller.abort();
      job.finish();
    }
  }

  async poll(): Promise<void> {
    const jobs = Array.from(this.sites.values(), (site) => {
      if (site.job) return site.job.done;
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      site.job = { site, controller: new AbortController(), done, finish };
      this.queue.push(site.job);
      return done;
    });
    this.drainQueue();
    await Promise.all(jobs);
  }

  list(): SiteHealthSummary[] {
    const now = this.now();
    return Array.from(this.sites.values()).filter(site => !site.accessRevoked).map(site => this.summarize(site, now));
  }

  get(siteId: string): SiteHealthSummary | undefined {
    const site = this.sites.get(siteId);
    return site && !site.accessRevoked ? this.summarize(site, this.now()) : undefined;
  }

  private summarize(site: SiteState, now: number): SiteHealthSummary {
    const lastSuccessfulPoll = site.lastSuccessfulPoll;
    let freshness: SiteHealthSummary["freshness"];
    if (lastSuccessfulPoll === null) {
      freshness = site.lastPollFailed ? "unavailable" : "pending";
    } else {
      const expired = now - lastSuccessfulPoll >= this.options.staleAfterMs;
      freshness = site.lastPollFailed || expired ? "stale" : "current";
    }
    const reading = copyReading(site.reading ?? missing);
    return {
      ...site.descriptor,
      ...reading,
      health: freshness === "current" ? reading.health : "unknown",
      lastSuccessfulPoll,
      freshness,
    };
  }

  private drainQueue(): void {
    while (this.active < this.options.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      void this.run(job).finally(() => {
        this.active--;
        if (job.site.job === job) job.site.job = undefined;
        job.finish();
        this.drainQueue();
      });
    }
  }

  private async run({ site, controller }: PollJob): Promise<void> {
    const { signal } = controller;
    const id = site.descriptor.id;
    const deadline = setTimeout(() => controller.abort(), this.options.deadlineMs);
    let onAbort!: () => void;
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const reading = await Promise.race([this.options.read(id, signal), aborted]);
      if (this.sites.get(id) !== site) return;
      if (!reading || signal.aborted) {
        site.lastPollFailed = true;
        return;
      }
      const now = this.now();
      const observedAt = reading.observedAt ?? now;
      if (!Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > now) {
        site.lastPollFailed = true;
        return;
      }
      if (site.lastSuccessfulPoll !== null && observedAt < site.lastSuccessfulPoll) return;
      site.reading = copyReading(reading);
      site.lastSuccessfulPoll = observedAt;
      site.lastPollFailed = false;
      site.accessRevoked = false;
    } catch (error) {
      if (this.sites.get(id) !== site) return;
      site.lastPollFailed = true;
      if (error instanceof SiteAccessRevoked) {
        site.accessRevoked = true;
        site.reading = undefined;
        site.lastSuccessfulPoll = null;
      }
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

import { CommandError } from "../errors";
import { acknowledgeAlert, evaluateAlert, validateAlertRule, type AlertEvent, type AlertMeasurement, type AlertRule, type AlertState } from "./alerts";
import { deliverAlert, validateDestination, type DeliveryDestination, type DeliveryOptions, type DeliveryResult } from "./delivery";
import type { AuthorizedMixedSite, MixedProviderSnapshot } from "../providers/mixedSite";
import { SiteAccessRevoked, SiteHealthScheduler, type SiteDescriptor, type SiteHealthReading } from "./sites";

export type AuthorizedSite = SiteDescriptor & { manageAlerts: boolean; accountId?: string | null };
export type SiteObservation = SiteHealthReading & { measurements: readonly AlertMeasurement[] };

export type OperationsSource = {
  /** Membership must be authoritative for the current session. */
  membership(signal: AbortSignal): Promise<readonly AuthorizedSite[]>;
  /** The collector controls upstream requests. Consumers read its scoped observations. */
  read(site: Readonly<AuthorizedSite>, signal: AbortSignal): Promise<SiteObservation>;
};

export type SiteInventoryReader = (site: AuthorizedMixedSite) => Promise<MixedProviderSnapshot>;

type DeliveryKind = DeliveryDestination["kind"];
type DeliveryState = {
  destination: DeliveryDestination;
  result: DeliveryResult | null;
  pending: AlertEvent[];
  active?: AbortController;
};

export type OperationsOptions = {
  source: OperationsSource;
  readInventory?: SiteInventoryReader;
  now?: () => number;
  /** Demo-only UI polling may evaluate synthetic alerts when delivery is disabled. */
  evaluateOnRead?: boolean;
  /** Admin-controlled host allowlist. No command can expand it. */
  allowedDestinations?: readonly DeliveryDestination[];
  delivery?: Omit<DeliveryOptions, "getPolicy" | "signal">;
};

type RuleEntry = { rule: AlertRule; activatedAt: number; state?: AlertState };
type SiteState = {
  descriptor: AuthorizedSite;
  rules: Map<string, RuleEntry>;
  history: AlertEvent[];
  delivery: Map<DeliveryKind, DeliveryState>;
  measurements?: readonly AlertMeasurement[];
  inventory?: { controller: AbortController; pending: Promise<MixedProviderSnapshot> };
};

const MAX_EVENTS = 100;
const MAX_RULES_PER_SITE = 32;
const POLL_INTERVAL = 30_000;
const deadlineError = () => new CommandError("network_error", "Site membership is unavailable.");

/** One instance per host session. The collector can call refresh() after publishing new observations. */
export class SiteOperations {
  private readonly sites = new Map<string, SiteState>();
  private readonly scheduler: SiteHealthScheduler;
  private readonly now: () => number;
  private membershipRead?: Promise<void>;
  private membershipAbort?: AbortController;
  private generation = 0;
  private membershipValid = false;
  private healthPoll?: Promise<void>;
  private lastPoll: number | null = null;

  constructor(private readonly options: Readonly<OperationsOptions>) {
    this.now = options.now ?? Date.now;
    this.scheduler = new SiteHealthScheduler({
      concurrency: 2,
      deadlineMs: 4_000,
      staleAfterMs: 120_000,
      now: this.now,
      read: async (siteId, signal) => {
        const site = this.sites.get(siteId);
        if (!site) throw deadlineError();
        try {
          const reading = await options.source.read(site.descriptor, signal);
          if (this.sites.get(siteId) === site && !signal.aborted) site.measurements = reading.measurements;
          return reading;
        } catch (error) {
          if (error instanceof SiteAccessRevoked && this.sites.get(siteId) === site) site.inventory?.controller.abort();
          throw error;
        }
      },
    });
  }

  clear(): void {
    this.generation++;
    this.membershipAbort?.abort();
    this.membershipRead = undefined;
    this.membershipValid = false;
    this.lastPoll = null;
    this.healthPoll = undefined;
    this.replaceMembership([]);
  }

  private replaceMembership(authorized: readonly AuthorizedSite[]): void {
    const descriptors = new Map(authorized.map(site => [site.id, site]));
    let accountChanged = false;
    let changed = false;
    for (const [id, site] of this.sites) {
      const next = descriptors.get(id);
      if (!next || next.accountId !== site.descriptor.accountId) {
        accountChanged ||= next !== undefined;
        this.stopDelivery(site);
        site.inventory?.controller.abort();
        this.sites.delete(id);
        changed = true;
      }
    }
    if (accountChanged) this.scheduler.setAuthorizedSites([...this.sites.values()].map(site => site.descriptor));
    for (const descriptor of descriptors.values()) {
      const old = this.sites.get(descriptor.id);
      if (old) {
        if (!descriptor.manageAlerts) {
          this.stopDelivery(old);
          old.delivery.clear();
          for (const entry of old.rules.values()) entry.state = undefined;
        }
        old.descriptor = { ...descriptor };
      } else {
        this.sites.set(descriptor.id, { descriptor: { ...descriptor }, rules: new Map(), history: [], delivery: new Map() });
        changed = true;
      }
    }
    this.scheduler.setAuthorizedSites(authorized);
    if (changed) this.lastPoll = null;
  }

  private checkMembership(): Promise<void> {
    if (this.membershipRead) return this.membershipRead;
    const generation = this.generation;
    const source = this.options.source;
    const controller = new AbortController();
    this.membershipAbort = controller;
    const pending = (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const sites = await Promise.race([
          source.membership(controller.signal),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort();
              reject(deadlineError());
            }, 4_000);
          }),
        ]);
        if (generation !== this.generation) throw deadlineError();
        this.replaceMembership(sites);
        this.membershipValid = true;
      } catch {
        if (generation === this.generation) {
          this.membershipValid = false;
          for (const site of this.sites.values()) {
            this.stopDelivery(site);
            site.inventory?.controller.abort();
          }
          this.lastPoll = null;
          this.healthPoll = undefined;
          this.scheduler.setAuthorizedSites([]);
        }
        throw deadlineError();
      } finally {
        clearTimeout(timeout);
      }
    })().finally(() => {
      if (this.membershipRead === pending) {
        this.membershipRead = undefined;
        this.membershipAbort = undefined;
      }
    });
    this.membershipRead = pending;
    return pending;
  }

  private async loadHealth(): Promise<void> {
    await this.checkMembership();
    if (this.healthPoll) return this.healthPoll;
    if (this.lastPoll !== null && this.now() - this.lastPoll < POLL_INTERVAL) return;
    this.lastPoll = this.now();
    for (const site of this.sites.values()) site.measurements = undefined;
    const poll = this.scheduler.poll().finally(() => {
      if (this.healthPoll === poll) this.healthPoll = undefined;
    });
    this.healthPoll = poll;
    await poll;
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    await this.loadHealth();
    if (generation !== this.generation || !this.membershipValid) return;
    for (const site of this.sites.values()) this.observe(site, site.measurements);
  }

  private readHealth(): Promise<void> {
    const evaluateDemo = this.options.evaluateOnRead === true && !this.options.allowedDestinations?.length;
    return evaluateDemo ? this.refresh() : this.loadHealth();
  }

  async overview() {
    const generation = this.generation;
    await this.readHealth();
    this.requireCurrentSession(generation);
    return this.scheduler.list();
  }

  async detail(siteId: string) {
    const generation = this.generation;
    await this.readHealth();
    this.requireCurrentSession(generation);
    const site = this.requireSite(siteId);
    const health = this.scheduler.get(siteId);
    if (!health) throw new CommandError("access_denied", "You do not have access to this site operation.");
    return {
      site: health,
      canReadInventory: !!this.options.readInventory && !!site.descriptor.accountId,
      canManageAlerts: site.descriptor.manageAlerts,
      canConfigureDelivery: site.descriptor.manageAlerts && !!this.options.allowedDestinations?.length,
      rules: [...site.rules.values()].map(({ rule, state }) => ({
        rule: structuredClone(rule),
        incident: state?.incident ? { ...state.incident } : null,
      })),
      events: site.history.map(event => ({ ...event })),
      delivery: [...site.delivery.entries()].map(([kind, { result }]) => ({ kind, result: result && { ...result } })),
    };
  }

  async inventory(siteId: string) {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const site = this.requireSite(siteId);
    const read = this.options.readInventory;
    if (!read || !site.descriptor.accountId) return { state: "unavailable" as const };

    let job = site.inventory;
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const { signal } = controller;
      const pending = read({ accountId: site.descriptor.accountId, networkId: siteId, signal }).finally(() => {
        if (site.inventory?.controller === controller) site.inventory = undefined;
      });
      job = { controller, pending };
      site.inventory = job;
    }
    try {
      const snapshot = await job.pending;
      if (job.controller.signal.aborted || this.requireSite(siteId) !== site) {
        throw new CommandError("access_denied", "Site inventory access changed during the read.");
      }
      return { state: "available" as const, snapshot };
    } catch (error) {
      if (job.controller.signal.aborted) throw new CommandError("access_denied", "Site inventory access changed during the read.");
      throw error;
    }
  }

  async saveRule(rule: AlertRule): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const site = this.requireSite(rule.siteId, true);
    try {
      validateAlertRule(rule);
    } catch (error) {
      throw new CommandError("bad_params", error instanceof RangeError ? error.message : "Invalid alert rule.");
    }
    const existing = site.rules.get(rule.id);
    if (existing && JSON.stringify(existing.rule) === JSON.stringify(rule)) return;
    if (!existing && site.rules.size >= MAX_RULES_PER_SITE) {
      throw new CommandError("bad_params", "This site already has the maximum number of rules.");
    }
    site.rules.set(rule.id, { rule: structuredClone(rule), activatedAt: this.now() });
  }

  async removeRule(siteId: string, ruleId: string): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    this.requireSite(siteId, true).rules.delete(ruleId);
  }

  async acknowledge(siteId: string, ruleId: string, incidentId: string): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const entry = this.requireSite(siteId, true).rules.get(ruleId);
    if (!entry?.state || entry.state.incident?.id !== incidentId) {
      throw new CommandError("bad_params", "The incident is no longer active.");
    }
    entry.state = acknowledgeAlert(entry.state, incidentId);
  }

  async configureDelivery(siteId: string, kind: DeliveryKind, endpoint: string | null): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const site = this.requireSite(siteId, true);
    const existing = site.delivery.get(kind);
    if (endpoint === null) {
      existing?.active?.abort();
      site.delivery.delete(kind);
      return;
    }
    const allowLoopback = this.options.delivery?.allowLoopbackFixtures === true;
    const candidate = validateDestination({ kind, endpoint }, allowLoopback);
    const match = candidate && this.options.allowedDestinations?.some(destination =>
      destination.kind === kind && validateDestination(destination, allowLoopback)?.endpoint === candidate.endpoint,
    );
    if (!candidate || !match) throw new CommandError("bad_params", "That destination is outside the host allowlist.");
    if (existing?.destination.endpoint === candidate.endpoint) return;
    existing?.active?.abort();
    site.delivery.set(kind, { destination: candidate, result: null, pending: [] });
  }

  private requireCurrentSession(generation: number): void {
    if (this.generation !== generation) throw new CommandError("access_denied", "The site session changed.");
  }

  private requireSite(siteId: string, manageAlerts = false): SiteState {
    const site = this.sites.get(siteId);
    if (!this.membershipValid || !site || (manageAlerts && !site.descriptor.manageAlerts)) {
      throw new CommandError("access_denied", "You do not have access to this site operation.");
    }
    return site;
  }

  private observe(site: SiteState, measurements?: readonly AlertMeasurement[]): void {
    if (!site.descriptor.manageAlerts) return;
    const now = this.now();
    const latest = new Map<AlertMeasurement["metric"], AlertMeasurement>();
    for (const sample of measurements ?? []) {
      if (sample.siteId === site.descriptor.id && sample.at <= now && sample.at > (latest.get(sample.metric)?.at ?? -1)) {
        latest.set(sample.metric, sample);
      }
    }
    for (const entry of site.rules.values()) {
      const { metric } = entry.rule;
      const failedRead = { siteId: site.descriptor.id, metric, at: now, value: null };
      const sample = measurements ? latest.get(metric) : failedRead;
      const { state, events } = evaluateAlert(entry.rule, entry.state,
        sample && sample.at >= entry.activatedAt ? sample : undefined, now);
      entry.state = state;
      for (const event of events) {
        site.history.unshift(event);
        site.history.length = Math.min(site.history.length, MAX_EVENTS);
        for (const [kind, delivery] of site.delivery) {
          if (delivery.pending.length >= MAX_EVENTS) {
            delivery.result = { status: "failed", attempts: 0 };
            continue;
          }
          delivery.pending.push(event);
          if (!delivery.active) void this.dispatch(site, kind, delivery);
        }
      }
    }
  }

  private stopDelivery(site: SiteState): void {
    for (const delivery of site.delivery.values()) {
      delivery.pending.length = 0;
      delivery.active?.abort();
    }
  }

  private async dispatch(site: SiteState, kind: DeliveryKind, delivery: DeliveryState): Promise<void> {
    const active = new AbortController();
    delivery.active = active;
    try {
      while (delivery.pending.length && !active.signal.aborted) {
        const event = delivery.pending.shift()!;
        const result = await deliverAlert(event, {
          ...this.options.delivery,
          signal: active.signal,
          getPolicy: (id) => {
            if (!this.membershipValid || this.sites.get(id) !== site || !site.descriptor.manageAlerts || site.delivery.get(kind) !== delivery) return;
            return {
              authorized: true,
              enabled: true,
              destination: delivery.destination,
              allowedDestinations: this.options.allowedDestinations ?? [],
            };
          },
        });
        if (site.delivery.get(kind) === delivery) delivery.result = result;
      }
    } finally {
      delivery.active = undefined;
    }
  }
}

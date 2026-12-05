import type { AlertConfiguration, OperationsConfigStore } from "./config-store";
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
type PendingDelivery = { event: AlertEvent; eligible: () => boolean };
type DeliveryState = {
  destination: DeliveryDestination;
  result: DeliveryResult | null;
  pending: PendingDelivery[];
  active?: AbortController;
};

export type OperationsOptions = {
  source: OperationsSource;
  readInventory?: SiteInventoryReader;
  now?: () => number;
  /** Demo-only UI polling may evaluate synthetic alerts when delivery is disabled. */
  evaluateOnRead?: boolean;
  configuration?: OperationsConfigStore;
  /** eero-backed hosts verify the current owner's right before accessing saved alert policy. */
  authorize?: (site: Readonly<AuthorizedSite>) => Promise<boolean>;
  collectionEnabled?: (siteId: string) => Promise<boolean>;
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
const ruleLimit = () => new CommandError("bad_params", "This site already has the maximum number of rules.");
const missingIncident = () => new CommandError("bad_params", "The incident is no longer active.");
const deniedOperation = () => new CommandError("access_denied", "You do not have access to this site operation.");
const unavailableConfiguration = () => new CommandError("network_error", "Saved alert configuration is unavailable.");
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
        if (!descriptor.manageAlerts && !this.options.authorize) {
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
    const evaluateDemo = this.options.evaluateOnRead === true && !this.options.configuration && !this.options.allowedDestinations?.length;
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
    const canManage = await this.canManage(site);
    const saved = canManage && await this.loadConfiguration(site);
    this.requireCurrentSession(generation);
    if (!this.isCurrent(site)) throw new CommandError("access_denied", "You do not have access to this site operation.");
    if (saved) this.applyDelivery(site, saved.destinations);
    return {
      site: health,
      canReadInventory: !!this.options.readInventory && !!site.descriptor.accountId,
      canManageAlerts: canManage,
      canConfigureDelivery: canManage && !!this.options.allowedDestinations?.length,
      rules: (saved ? saved.rules.map(rule => ({
        rule, state: saved.checkpoints.find(checkpoint => checkpoint.ruleId === rule.id)?.state,
      })) : canManage ? [...site.rules.values()] : []).map(({ rule, state }) => ({
        rule: structuredClone(rule),
        incident: state?.incident ? { ...state.incident } : null,
      })),
      events: (saved ? saved.events : canManage ? site.history : []).map(event => ({ ...event })),
      delivery: (canManage ? [...site.delivery.entries()] : []).map(([kind, { result }]) => ({ kind, result: result && { ...result } })),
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
      if (job.controller.signal.aborted || !this.isCurrent(site)) {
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
    const site = await this.requireManage(rule.siteId);
    try {
      validateAlertRule(rule);
    } catch (error) {
      throw new CommandError("bad_params", error instanceof RangeError ? error.message : "Invalid alert rule.");
    }
    if (await this.changeConfiguration(site, config => {
      const existing = config.rules.find(old => old.id === rule.id);
      if (existing && JSON.stringify(existing) === JSON.stringify(rule)) return;
      if (!existing && config.rules.length >= MAX_RULES_PER_SITE) throw ruleLimit();
      config.rules = [...config.rules.filter(old => old.id !== rule.id), structuredClone(rule)];
      config.checkpoints = config.checkpoints.filter(entry => entry.ruleId !== rule.id);
      config.activatedAt = [...config.activatedAt.filter(entry => entry.ruleId !== rule.id), { ruleId: rule.id, at: this.now() }];
    })) return;
    const existing = site.rules.get(rule.id);
    if (existing && JSON.stringify(existing.rule) === JSON.stringify(rule)) return;
    if (!existing && site.rules.size >= MAX_RULES_PER_SITE) {
      throw ruleLimit();
    }
    site.rules.set(rule.id, { rule: structuredClone(rule), activatedAt: this.now() });
  }

  async removeRule(siteId: string, ruleId: string): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const site = await this.requireManage(siteId);
    if (await this.changeConfiguration(site, config => {
      config.rules = config.rules.filter(rule => rule.id !== ruleId);
      config.activatedAt = config.activatedAt.filter(entry => entry.ruleId !== ruleId);
      config.checkpoints = config.checkpoints.filter(entry => entry.ruleId !== ruleId);
    })) return;
    site.rules.delete(ruleId);
  }

  async acknowledge(siteId: string, ruleId: string, incidentId: string): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const site = await this.requireManage(siteId);
    if (await this.changeConfiguration(site, config => {
      const entry = config.checkpoints.find(checkpoint => checkpoint.ruleId === ruleId);
      if (!entry || entry.state.incident?.id !== incidentId) throw missingIncident();
      entry.state = acknowledgeAlert(entry.state, incidentId);
    })) return;
    const entry = site.rules.get(ruleId);
    if (!entry?.state || entry.state.incident?.id !== incidentId) {
      throw missingIncident();
    }
    entry.state = acknowledgeAlert(entry.state, incidentId);
  }

  async configureDelivery(siteId: string, kind: DeliveryKind, endpoint: string | null): Promise<void> {
    const generation = this.generation;
    await this.checkMembership();
    this.requireCurrentSession(generation);
    const site = await this.requireManage(siteId);
    const candidate = endpoint === null ? null : this.allowed({ kind, endpoint });
    if (endpoint !== null && !candidate) throw new CommandError("bad_params", "That destination is outside the host allowlist.");
    if (await this.changeConfiguration(site, config => {
      config.destinations = config.destinations.filter(destination => destination.kind !== kind);
      if (candidate) config.destinations.push(candidate);
    })) {
      const saved = await this.loadConfiguration(site);
      if (saved && this.isCurrent(site)) this.applyDelivery(site, saved.destinations);
      return;
    }
    const next = [...site.delivery.values()].map(entry => entry.destination).filter(destination => destination.kind !== kind);
    this.applyDelivery(site, candidate ? [...next, candidate] : next);
  }

  /** Called by the one monitoring coordinator before its scope-specific collection. */
  async collectionSites(): Promise<string[]> {
    await this.checkMembership();
    return [...this.sites.keys()];
  }

  /** Commit event state before queuing any opted-in delivery. Repeated samples cannot resend the event. */
  async consumeCollected(
    siteId: string, measurements: readonly AlertMeasurement[], canSend: () => boolean, observationStartedAt?: number,
  ): Promise<void> {
    const site = this.sites.get(siteId);
    if (!site || !this.durableAccount(site) || !canSend() || !this.isCurrent(site)) return;
    const initial = await this.loadConfiguration(site);
    if (!initial?.rules.length || !await this.canManage(site) ||
        (this.options.collectionEnabled && !await this.options.collectionEnabled(siteId).catch(() => false)) || !canSend()) return;
    const now = this.now();
    const events: AlertEvent[] = [];
    const saved = await this.changeConfiguration(site, config => {
      if (!canSend()) return;
      config.checkpoints = config.rules.map(rule => {
        const previous = config.checkpoints.find(entry => entry.ruleId === rule.id)?.state;
        // The old alert's ending remains unknown; a new viewpoint cannot prove recovery.
        const prior = observationStartedAt !== undefined &&
          (previous?.lastSample?.at ?? previous?.evaluatedAt ?? -1) <= observationStartedAt ? undefined : previous;
        const activeFrom = config.activatedAt.find(entry => entry.ruleId === rule.id)?.at ?? now;
        const samples = measurements.filter(sample =>
          sample.siteId === siteId && sample.metric === rule.metric && sample.at >= activeFrom && sample.at <= now &&
          (observationStartedAt === undefined || sample.at > observationStartedAt));
        const sample = samples.at(-1);
        // MON's half-open shutdown gap can start at the recorded sample's own time.
        const gap = samples.findLast(item => item.value === null && item.at >= (prior?.lastSample?.at ?? -1));
        const before = prior && gap ? {
          ...prior, lastSample: { at: gap.at, value: null }, qualifyingSince: undefined,
        } : prior;
        const result = evaluateAlert(rule, before, sample, now);
        events.push(...result.events);
        return { ruleId: rule.id, state: result.state };
      });
      config.events = [...events, ...config.events].slice(0, MAX_EVENTS);
    });
    if (!saved || !canSend() || !this.isCurrent(site)) return;
    this.applyDelivery(site, saved.destinations);
    for (const event of events) this.queueDelivery(site, event, canSend);
  }

  private durableAccount(site: SiteState): string | undefined {
    return this.options.configuration && site.descriptor.accountId || undefined;
  }

  private async loadConfiguration(site: SiteState): Promise<AlertConfiguration | undefined> {
    const account = this.durableAccount(site);
    if (!account) return;
    try {
      return await this.options.configuration!.read(account, site.descriptor.id);
    } catch {
      this.stopDelivery(site);
      throw unavailableConfiguration();
    }
  }

  private async changeConfiguration(site: SiteState, apply: (config: AlertConfiguration) => void): Promise<AlertConfiguration | undefined> {
    const account = this.durableAccount(site);
    if (!account) return;
    try {
      return await this.options.configuration!.update(account, site.descriptor.id, config => {
        if (!this.isCurrent(site)) throw deniedOperation();
        apply(config);
      });
    } catch (error) {
      if (error instanceof CommandError) throw error;
      this.stopDelivery(site);
      throw unavailableConfiguration();
    }
  }

  private isCurrent(site: SiteState): boolean {
    return this.membershipValid && this.sites.get(site.descriptor.id) === site;
  }

  private async canManage(site: SiteState): Promise<boolean> {
    const authorize = this.options.authorize;
    if (!this.isCurrent(site)) return false;
    const allowed = this.options.configuration
      ? !!this.durableAccount(site) && (authorize ? await authorize(site.descriptor).catch(() => false) : site.descriptor.manageAlerts)
      : site.descriptor.manageAlerts;
    if (!allowed) this.stopDelivery(site);
    return allowed && this.isCurrent(site);
  }

  private async requireManage(siteId: string): Promise<SiteState> {
    const site = this.requireSite(siteId);
    if (!await this.canManage(site)) throw deniedOperation();
    return site;
  }

  private allowed(destination: DeliveryDestination): DeliveryDestination | undefined {
    const loopback = this.options.delivery?.allowLoopbackFixtures === true;
    const candidate = validateDestination(destination, loopback);
    if (candidate && this.options.allowedDestinations?.some(allowed =>
      allowed.kind === candidate.kind && validateDestination(allowed, loopback)?.endpoint === candidate.endpoint)) return candidate;
  }

  private applyDelivery(site: SiteState, destinations: readonly DeliveryDestination[]): void {
    const allowed = new Map<DeliveryKind, DeliveryDestination>();
    for (const destination of destinations) {
      const entry = this.allowed(destination);
      if (entry) allowed.set(entry.kind, entry);
    }
    for (const [kind, existing] of site.delivery) {
      if (allowed.get(kind)?.endpoint === existing.destination.endpoint) continue;
      existing.active?.abort();
      site.delivery.delete(kind);
    }
    for (const [kind, destination] of allowed) {
      if (!site.delivery.has(kind)) site.delivery.set(kind, { destination, result: null, pending: [] });
    }
  }

  private requireCurrentSession(generation: number): void {
    if (this.generation !== generation) throw new CommandError("access_denied", "The site session changed.");
  }

  private requireSite(siteId: string): SiteState {
    const site = this.sites.get(siteId);
    if (!site || !this.isCurrent(site)) throw deniedOperation();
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
        this.queueDelivery(site, event);
      }
    }
  }

  private queueDelivery(site: SiteState, event: AlertEvent, eligible = () => true): void {
    for (const [kind, delivery] of site.delivery) {
      if (delivery.pending.length >= MAX_EVENTS) {
        delivery.result = { status: "failed", attempts: 0 };
        continue;
      }
      delivery.pending.push({ event, eligible });
      if (!delivery.active) void this.dispatch(site, kind, delivery);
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
        const { event, eligible } = delivery.pending.shift()!;
        const result = await deliverAlert(event, {
          ...this.options.delivery,
          signal: active.signal,
          getPolicy: async (id) => {
            if (id !== site.descriptor.id || !this.isCurrent(site) || site.delivery.get(kind) !== delivery || active.signal.aborted || !eligible()) return;
            if (!await this.canManage(site)) return;
            if (this.durableAccount(site)) {
              if (this.options.collectionEnabled && !await this.options.collectionEnabled(id).catch(() => false)) return;
              const latest = await this.loadConfiguration(site).catch(() => undefined);
              if (!latest?.destinations.some(entry => entry.kind === kind && entry.endpoint === delivery.destination.endpoint)) return;
            }
            if (!this.isCurrent(site) || active.signal.aborted || site.delivery.get(kind) !== delivery || !eligible()) return;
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

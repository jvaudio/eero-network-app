import { mkdir, open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { alertMetrics, validateAlertRule, type AlertEvent, type AlertRule, type AlertState } from './alerts'
import { validateDestination, type DeliveryDestination } from './delivery'

export interface AlertConfiguration {
  rules: AlertRule[]
  destinations: DeliveryDestination[]
  checkpoints: { ruleId: string; state: AlertState }[]
  activatedAt: { ruleId: string; at: number }[]
  events: AlertEvent[]
}

export interface OperationsConfigStore {
  read(accountId: string, siteId: string): Promise<AlertConfiguration>
  update(
    accountId: string,
    siteId: string,
    mutate: (current: AlertConfiguration) => void,
  ): Promise<AlertConfiguration>
}

const version = 1
const maxRules = 100
const maxPayloadBytes = 1_048_576
const identity = z.string().min(1).max(200).regex(/^\S+$/)
const epoch = z.number().int().min(0).max(8_640_000_000_000_000)
const duration = z.number().int().nonnegative()
const ruleSchema = z.strictObject({
  id: identity,
  siteId: identity,
  metric: z.enum(alertMetrics),
  threshold: z.number(),
  recoveryThreshold: z.number(),
  durationMs: duration,
  recoveryDurationMs: duration.optional(),
  maxSampleAgeMs: duration,
  notifyRecovery: z.boolean().optional(),
  maintenance: z.array(z.strictObject({ startAt: epoch, endAt: epoch })).max(32).optional(),
  quietHours: z.array(z.strictObject({
    startMinuteUtc: z.number().int().min(0).max(1439),
    endMinuteUtc: z.number().int().min(0).max(1439),
  })).max(32).optional(),
})
const checkpointSchema = z.strictObject({
  ruleId: identity,
  state: z.strictObject({
    siteId: identity,
    ruleId: identity,
    metric: z.enum(alertMetrics),
    evaluatedAt: epoch,
    lastSample: z.strictObject({ at: epoch, value: z.number().nonnegative().nullable() }).optional(),
    qualifyingSince: epoch.optional(),
    incident: z.strictObject({ id: z.string().min(1).max(4096), acknowledged: z.boolean() }).optional(),
  }),
})
const configSchema = z.strictObject({
  rules: z.array(ruleSchema).max(maxRules),
  destinations: z.array(z.strictObject({
    kind: z.enum(['webhook', 'syslog']),
    endpoint: z.string().min(1).max(2048),
  })).max(16),
  checkpoints: z.array(checkpointSchema).max(maxRules),
  activatedAt: z.array(z.strictObject({ ruleId: identity, at: epoch })).max(maxRules),
  events: z.array(z.strictObject({
    id: z.string().min(1).max(4096),
    siteId: identity,
    ruleId: identity,
    metric: z.enum(alertMetrics),
    kind: z.enum(['breach', 'recovery']),
    at: epoch,
  })).max(100),
})

function decodeId(id: string): unknown {
  try {
    return JSON.parse(id)
  } catch {
    throw new Error('Invalid operations event identity')
  }
}

function validateIncidentId(id: string, siteId: string, ruleId: string, at: number): void {
  const start = decodeId(id)
  if (!Array.isArray(start) || start.length !== 3 || start[0] !== siteId || start[1] !== ruleId ||
      !epoch.safeParse(start[2]).success || start[2] > at || JSON.stringify(start) !== id) {
    throw new Error('Invalid operations incident identity')
  }
}

function validateConfiguration(
  input: unknown, siteId: string, allowLoopback: boolean,
): AlertConfiguration {
  const parsed = configSchema.safeParse(input)
  if (!parsed.success) throw new Error('Invalid operations configuration')
  const config = parsed.data
  const rules = new Map<string, AlertRule>()
  for (const rule of config.rules) {
    if (rule.siteId !== siteId || rules.has(rule.id)) throw new Error('Invalid operations rule scope')
    validateAlertRule(rule)
    rules.set(rule.id, rule)
  }

  const checkpoints = new Set<string>()
  for (const { ruleId, state } of config.checkpoints) {
    const rule = rules.get(ruleId)
    if (!rule || state.ruleId !== ruleId || state.siteId !== siteId || state.metric !== rule.metric ||
        checkpoints.has(ruleId)) {
      throw new Error('Invalid operations checkpoint scope')
    }
    if ((state.lastSample && state.lastSample.at > state.evaluatedAt) ||
        (state.qualifyingSince !== undefined && (
          state.lastSample?.value == null || state.qualifyingSince > state.lastSample.at
        ))) {
      throw new Error('Invalid operations checkpoint timing')
    }
    if (state.incident) {
      validateIncidentId(state.incident.id, siteId, ruleId, state.evaluatedAt)
    }
    checkpoints.add(ruleId)
  }

  const activations = new Set<string>()
  for (const { ruleId } of config.activatedAt) {
    if (!rules.has(ruleId) || activations.has(ruleId)) throw new Error('Invalid operations activation scope')
    activations.add(ruleId)
  }

  const events = new Set<string>()
  for (const event of config.events) {
    if (event.siteId !== siteId || events.has(event.id)) throw new Error('Invalid operations event scope')
    let incidentId = event.id
    if (event.kind === 'recovery') {
      const recovery = decodeId(event.id)
      if (!Array.isArray(recovery) || recovery.length !== 2 || typeof recovery[0] !== 'string' ||
          recovery[1] !== 'recovery' || JSON.stringify(recovery) !== event.id) {
        throw new Error('Invalid operations recovery identity')
      }
      incidentId = recovery[0]
    }
    validateIncidentId(incidentId, siteId, event.ruleId, event.at)
    events.add(event.id)
  }

  const endpoints = new Set<string>()
  for (const destination of config.destinations) {
    const validated = validateDestination(destination, allowLoopback)
    if (!validated) throw new Error('Invalid operations destination')
    const key = JSON.stringify([validated.kind, validated.endpoint])
    if (endpoints.has(key)) throw new Error('Duplicate operations destination')
    endpoints.add(key)
  }
  return config
}

function initialize(db: DatabaseSync): void {
  const current = db.prepare('PRAGMA user_version').get()?.user_version
  if (current === version) return
  if (current !== 0 || db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()) {
    throw new Error('Unsupported operations configuration database version')
  }
  db.exec(`
    CREATE TABLE operations_configuration (
      account_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (account_id, site_id)
    ) STRICT, WITHOUT ROWID;
    PRAGMA user_version = 1;
  `)
}

export function createOperationsConfigStore(
  rootDir: string,
  options?: { allowLoopbackFixtures?: boolean },
): OperationsConfigStore {
  const directory = resolve(rootDir)
  const file = resolve(directory, 'operations-config.sqlite')
  const allowLoopback = options?.allowLoopbackFixtures === true

  async function access(
    accountId: string,
    siteId: string,
    mutate?: (current: AlertConfiguration) => void,
  ): Promise<AlertConfiguration> {
    if (!identity.safeParse(accountId).success || !identity.safeParse(siteId).success) {
      throw new Error('Invalid operations configuration scope')
    }

    await mkdir(directory, { mode: 0o700, recursive: true })
    try {
      const handle = await open(file, 'wx', 0o600)
      await handle.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }

    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout = 2000; PRAGMA synchronous = FULL; BEGIN IMMEDIATE;')
      initialize(db)
      const row = db.prepare(
        `SELECT CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN payload END AS payload
         FROM operations_configuration WHERE account_id = ? AND site_id = ?`,
      ).get(maxPayloadBytes, accountId, siteId)
      let config: AlertConfiguration = {
        rules: [], destinations: [], checkpoints: [], activatedAt: [], events: [],
      }
      if (row) {
        try {
          if (typeof row.payload !== 'string' || Buffer.byteLength(row.payload) > maxPayloadBytes) {
            throw new Error('Invalid operations configuration payload')
          }
          config = validateConfiguration(JSON.parse(row.payload), siteId, allowLoopback)
        } catch {
          throw new Error('Stored operations configuration is invalid')
        }
      }
      if (mutate) {
        const result: unknown = mutate(config)
        if (result instanceof Promise) {
          void result.catch(() => {})
          throw new Error('Operations configuration updates require a synchronous mutation')
        }
        config = validateConfiguration(config, siteId, allowLoopback)
        const payload = JSON.stringify(config)
        if (Buffer.byteLength(payload) > maxPayloadBytes) {
          throw new Error('Operations configuration exceeds its storage limit')
        }
        db.prepare(`
          INSERT INTO operations_configuration (account_id, site_id, payload) VALUES (?, ?, ?)
          ON CONFLICT (account_id, site_id) DO UPDATE SET payload = excluded.payload
        `).run(accountId, siteId, payload)
      }
      db.exec('COMMIT')
      return config
    } finally {
      // Closing a connection rolls back any transaction that did not commit.
      db.close()
    }
  }

  return {
    read: (accountId, siteId) => access(accountId, siteId),
    update: (accountId, siteId, mutate) => access(accountId, siteId, mutate),
  }
}

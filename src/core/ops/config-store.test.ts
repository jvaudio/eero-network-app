import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { evaluateAlert, type AlertRule } from './alerts'
import { createOperationsConfigStore } from './config-store'

const siteId = 'synthetic-site'
const empty = { rules: [], destinations: [], checkpoints: [], activatedAt: [], events: [] }
const rule: AlertRule = {
  id: 'latency',
  siteId,
  metric: 'latencyMs',
  threshold: 100,
  recoveryThreshold: 80,
  maxSampleAgeMs: 10_000,
  durationMs: 0,
}

describe('local operations configuration', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mesh-ops-config-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('defaults to no destinations and isolates the same site ID across accounts', async () => {
    const store = createOperationsConfigStore(dir)
    expect(await store.read('account-a', siteId)).toEqual(empty)
    await store.update('account-a', siteId, (config) => {
      config.rules.push(rule)
      config.destinations.push({ kind: 'webhook', endpoint: 'https://example.invalid/hooks/mesh' })
    })
    expect(await store.read('account-b', siteId)).toEqual(empty)
    expect(await store.read('account-a', 'other-site')).toEqual(empty)
  })

  it('restores rules, destinations, and an evaluator checkpoint through a fresh store', async () => {
    const store = createOperationsConfigStore(dir)
    const output = evaluateAlert(rule, undefined, { siteId, metric: rule.metric, at: 100, value: 120 }, 100)
    const recovery = evaluateAlert(rule, output.state, { siteId, metric: rule.metric, at: 200, value: 70 }, 200)
    const saved = await store.update('account-a', siteId, (config) => {
      config.rules.push(rule)
      config.checkpoints.push({ ruleId: rule.id, state: output.state })
      config.activatedAt.push({ ruleId: rule.id, at: 99 })
      config.events.push(...output.events, ...recovery.events)
      config.destinations.push({ kind: 'webhook', endpoint: 'https://example.invalid/hooks/mesh' })
    })
    const reopened = await createOperationsConfigStore(dir).read('account-a', siteId)
    expect(reopened).toEqual(saved)
    expect(evaluateAlert(rule, reopened.checkpoints[0]!.state, undefined, 100).events).toEqual([])
  })

  it('retains concurrent edits from independent store instances', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `rule-${index}`)
    await Promise.all(names.map((id) =>
      createOperationsConfigStore(dir).update('account-a', siteId, (config) => {
        config.rules.push({ ...rule, id })
      }),
    ))
    const config = await createOperationsConfigStore(dir).read('account-a', siteId)
    expect(config.rules.map(({ id }) => id).sort()).toEqual([...names].sort())
  })

  it('rolls back unscoped values, unexpected fields, and credentials in endpoints', async () => {
    const store = createOperationsConfigStore(dir)
    await store.update('account-a', siteId, (config) => { config.rules.push(rule) })
    await expect(store.update('account-a', siteId, (config) => {
      config.rules.push({ ...rule, siteId: 'other-site' })
    })).rejects.toThrow('rule scope')
    await expect(store.update('account-a', siteId, (config) => {
      config.checkpoints.push({
        ruleId: rule.id,
        state: { siteId: 'other-site', ruleId: rule.id, metric: rule.metric, evaluatedAt: 0 },
      })
    })).rejects.toThrow('checkpoint scope')
    await expect(store.update('account-a', siteId, (config) => {
      Object.assign(config, { token: 'synthetic-credential' })
    })).rejects.toThrow('Invalid operations configuration')
    await expect(store.update('account-a', siteId, (config) => {
      config.destinations.push({ kind: 'webhook', endpoint: 'https://user:secret@example.invalid/' })
    })).rejects.toThrow('destination')
    await expect(store.update('account-a', siteId, (config) => {
      config.activatedAt.push({ ruleId: 'other-rule', at: 0 })
    })).rejects.toThrow('activation scope')
    await expect(store.update('account-a', siteId, (config) => {
      config.events.push({
        id: 'opaque string', ruleId: rule.id, siteId: 'other-site', metric: rule.metric, kind: 'breach', at: 0,
      })
    })).rejects.toThrow('event scope')
    expect(await store.read('account-a', siteId)).toEqual({ ...empty, rules: [rule] })
  })

  it('fails closed when a row, schema version, or database file is invalid', async () => {
    const store = createOperationsConfigStore(dir)
    await store.update('account-a', siteId, (config) => { config.rules.push(rule) })
    const file = join(dir, 'operations-config.sqlite')
    const db = new DatabaseSync(file)
    try {
      db.prepare('UPDATE operations_configuration SET payload = ?').run('{}')
      await expect(store.read('account-a', siteId)).rejects.toThrow('Stored operations configuration is invalid')
      const mutate = () => { throw new Error('must not mutate a corrupt configuration') }
      await expect(store.update('account-a', siteId, mutate)).rejects.toThrow('Stored operations configuration is invalid')
      db.exec('PRAGMA user_version = 999')
      await expect(store.read('account-a', siteId)).rejects.toThrow('Unsupported operations configuration database version')
    } finally {
      db.close()
    }
    await writeFile(file, 'invalid database')
    await expect(store.read('account-a', siteId)).rejects.toThrow()
  })
})

import { describe, expect, it } from 'vitest'
import {
  acknowledgeAlert,
  evaluateAlert,
  validateAlertRule,
  type AlertRule,
  type AlertState,
} from './alerts'

const latency: AlertRule = {
  id: 'latency',
  siteId: 'synthetic-east',
  metric: 'latencyMs',
  threshold: 100,
  recoveryThreshold: 80,
  durationMs: 10,
  recoveryDurationMs: 5,
  maxSampleAgeMs: 20,
}

function check(rule: AlertRule, previous: AlertState | undefined, at: number, value: number | null) {
  return evaluateAlert(rule, previous, { siteId: rule.siteId, metric: rule.metric, at, value }, at)
}

describe('alert conditions', () => {
  it('requires sustained readings, deduplicates, acknowledges, and recovers with hysteresis', () => {
    let result = check(latency, undefined, 0, 100)
    expect(result.events).toEqual([])
    result = evaluateAlert(latency, result.state, undefined, 10)
    expect(result.events).toEqual([])
    result = check(latency, result.state, 10, 100)
    expect(result.events).toEqual([{
      id: result.state.incident?.id,
      siteId: latency.siteId,
      ruleId: latency.id,
      metric: latency.metric,
      kind: 'breach',
      at: 10,
    }])
    const incidentId = result.events[0]!.id
    expect(acknowledgeAlert(result.state, 'other-event')).toBe(result.state)
    const acknowledged = acknowledgeAlert(result.state, incidentId)
    result = check(latency, acknowledged, 15, 500)
    expect(result.events).toEqual([])
    expect(result.state.incident?.acknowledged).toBe(true)

    result = check(latency, result.state, 20, 90)
    expect(result.state.qualifyingSince).toBeUndefined()
    result = check(latency, result.state, 25, 80)
    expect(result.events).toEqual([])
    result = check(latency, result.state, 30, 70)
    expect(result.events.map((event) => event.kind)).toEqual(['recovery'])
    expect(result.events[0]!.id).not.toBe(incidentId)
    expect(result.state.incident).toBeUndefined()
    result = check(latency, result.state, 34, 70)
    expect(result.events).toEqual([])
    result = check(latency, result.state, 35, 100)
    result = check(latency, result.state, 45, 100)
    expect(result.events[0]!.id).not.toBe(incidentId)
    expect(result.state.incident?.acknowledged).toBe(false)
  })

  it('releases sustained breaches when overlapping UTC quiet hours and maintenance both end', () => {
    const midnight = Date.UTC(2026, 0, 2)
    const releaseAt = midnight + 60_002
    const rule = {
      ...latency,
      maxSampleAgeMs: 120_000,
      quietHours: [{ startMinuteUtc: 1439, endMinuteUtc: 1 }],
      maintenance: [{ startAt: midnight - 100, endAt: releaseAt }],
    }
    let result = check(rule, undefined, midnight - 15, 120)
    result = check(rule, result.state, midnight - 5, 120)
    expect(result.events).toEqual([])
    result = evaluateAlert(rule, result.state, undefined, midnight + 60_000)
    expect(result.events).toEqual([])
    result = evaluateAlert(rule, result.state, undefined, releaseAt)
    expect(result.events.map(({ kind, at }) => ({ kind, at }))).toEqual([
      { kind: 'breach', at: releaseAt },
    ])
    expect(evaluateAlert(rule, result.state, undefined, releaseAt).events).toEqual([])
  })

  it('discards a suppressed transient breach and clears incidents with recovery notifications disabled', () => {
    const rule = { ...latency, durationMs: 0, recoveryDurationMs: 0, notifyRecovery: false,
      maintenance: [{ startAt: 0, endAt: 10 }] }
    let result = check(rule, undefined, 1, 130)
    expect(result.events).toEqual([])
    result = check(rule, result.state, 9, 70)
    result = evaluateAlert(rule, result.state, undefined, 10)
    expect(result.events).toEqual([])
    result = check(rule, result.state, 11, 130)
    expect(result.events.map((event) => event.kind)).toEqual(['breach'])
    result = check(rule, result.state, 12, 70)
    expect(result.events).toEqual([])
    expect(result.state.incident).toBeUndefined()
  })

  it('suppresses a qualified recovery until the maintenance window ends', () => {
    const rule = { ...latency, maintenance: [{ startAt: 15, endAt: 30 }] }
    let result = check(rule, undefined, 0, 130)
    result = check(rule, result.state, 10, 130)
    result = check(rule, result.state, 16, 70)
    result = check(rule, result.state, 21, 70)
    expect(result.events).toEqual([])
    expect(result.state.incident).toBeDefined()
    result = evaluateAlert(rule, result.state, undefined, 30)
    expect(result.events.map((event) => event.kind)).toEqual(['recovery'])
  })

  it('ignores replayed, out-of-order, future, and cross-site measurements', () => {
    let result = check(latency, undefined, 10, 120)
    for (const measurement of [
      { siteId: latency.siteId, metric: latency.metric, at: 10, value: 70 },
      { siteId: latency.siteId, metric: latency.metric, at: 9, value: 70 },
      { siteId: latency.siteId, metric: latency.metric, at: 21, value: 70 },
      { siteId: 'synthetic-west', metric: latency.metric, at: 20, value: 70 },
    ]) {
      result = evaluateAlert(latency, result.state, measurement, 20)
      expect(result.events).toEqual([])
      expect(result.state.lastSample).toEqual({ at: 10, value: 120 })
    }
    const west = { ...latency, siteId: 'synthetic-west', durationMs: 0 }
    expect(() => check(west, result.state, 20, 120)).toThrow(RangeError)
    const westResult = check(west, undefined, 20, 120)
    result = check(latency, result.state, 20, 120)
    expect(westResult.events[0]!.siteId).toBe(west.siteId)
    expect(result.events[0]!.siteId).toBe(latency.siteId)
    expect(westResult.events[0]!.id).not.toBe(result.events[0]!.id)
  })

  it('resets qualification across explicit missing data, stale readings, and gaps', () => {
    let result = check(latency, undefined, 0, 120)
    result = check(latency, result.state, 9, null)
    result = check(latency, result.state, 10, 120)
    expect(result.events).toEqual([])
    result = check(latency, result.state, 35, 120)
    expect(result.events).toEqual([])
    result = evaluateAlert(latency, result.state, undefined, 56)
    expect(result.state.qualifyingSince).toBeUndefined()
    result = check(latency, result.state, 57, 120)
    result = check(latency, result.state, 67, 120)
    expect(result.events.map((event) => event.kind)).toEqual(['breach'])
    result = evaluateAlert(latency, result.state, undefined, 88)
    expect(result.events).toEqual([])
    expect(result.state.incident).toBeDefined()
  })

  it('validates metric bounds, hysteresis, and window configuration', () => {
    const dns = { ...latency, metric: 'dnsFailure', threshold: 1, recoveryThreshold: 0 } as const
    expect(() => validateAlertRule(dns)).not.toThrow()
    expect(() => validateAlertRule({ ...dns, threshold: 2 })).toThrow(RangeError)
    expect(() => validateAlertRule({ ...latency, recoveryThreshold: 100 })).toThrow(RangeError)
    expect(() => validateAlertRule({ ...latency, maintenance: [{ startAt: 2, endAt: 1 }] }))
      .toThrow(RangeError)
    expect(() => validateAlertRule({ ...latency, quietHours: [{ startMinuteUtc: 0, endMinuteUtc: 0 }] }))
      .toThrow(RangeError)
  })
})

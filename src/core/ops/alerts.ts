export const alertMetrics = [
  'latencyMs',
  'lossPercent',
  'jitterMs',
  'dnsFailure',
  'eeroUnreachable',
  'gatewayUnreachable',
] as const

export type AlertMetric = (typeof alertMetrics)[number]

export interface AlertRule {
  id: string
  siteId: string
  metric: AlertMetric
  threshold: number
  recoveryThreshold: number
  durationMs: number
  recoveryDurationMs?: number
  maxSampleAgeMs: number
  notifyRecovery?: boolean
  /** Epoch milliseconds. Start inclusive, end exclusive. */
  maintenance?: { startAt: number; endAt: number }[]
  /** Daily UTC minutes. End exclusive. A smaller end crosses UTC midnight. */
  quietHours?: { startMinuteUtc: number; endMinuteUtc: number }[]
}

export interface AlertMeasurement {
  siteId: string
  metric: AlertMetric
  at: number
  /** Null represents an unavailable reading. Binary metrics use 0 and 1. */
  value: number | null
}

export interface AlertEvent {
  id: string
  siteId: string
  ruleId: string
  metric: AlertMetric
  kind: 'breach' | 'recovery'
  at: number
}

export interface AlertState {
  siteId: string
  ruleId: string
  metric: AlertMetric
  evaluatedAt: number
  lastSample?: { at: number; value: number | null }
  qualifyingSince?: number
  incident?: { id: string; acknowledged: boolean }
}

const isEpoch = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000

const isDuration = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

const isUtcMinute = (value: number): boolean => Number.isInteger(value) && value >= 0 && value < 1440

function isMetricValue(metric: AlertMetric, value: number): boolean {
  if (!Number.isFinite(value) || value < 0) return false
  if (metric === 'latencyMs' || metric === 'jitterMs') return true
  if (metric === 'lossPercent') return value <= 100
  return value === 0 || value === 1
}

export function validateAlertRule(rule: AlertRule): void {
  if (!rule.id.trim() || !rule.siteId.trim() || !alertMetrics.includes(rule.metric)) {
    throw new RangeError('Invalid alert identity')
  }
  if (
    !isMetricValue(rule.metric, rule.threshold) ||
    !isMetricValue(rule.metric, rule.recoveryThreshold) ||
    rule.recoveryThreshold >= rule.threshold
  ) {
    throw new RangeError('The recovery threshold must be lower than the breach threshold')
  }
  if (
    !isDuration(rule.durationMs) ||
    !isDuration(rule.recoveryDurationMs ?? 0) ||
    !isDuration(rule.maxSampleAgeMs) ||
    rule.maxSampleAgeMs === 0
  ) {
    throw new RangeError('Invalid alert timing')
  }
  for (const { startAt, endAt } of rule.maintenance ?? []) {
    if (!isEpoch(startAt) || !isEpoch(endAt) || endAt <= startAt) {
      throw new RangeError('Invalid maintenance window')
    }
  }
  for (const { startMinuteUtc, endMinuteUtc } of rule.quietHours ?? []) {
    if (
      !isUtcMinute(startMinuteUtc) ||
      !isUtcMinute(endMinuteUtc) ||
      startMinuteUtc === endMinuteUtc
    ) {
      throw new RangeError('Invalid UTC quiet hours')
    }
  }
}

function isSuppressed(rule: AlertRule, now: number): boolean {
  if (rule.maintenance?.some(({ startAt, endAt }) => startAt <= now && now < endAt)) {
    return true
  }
  const minute = Math.floor(now / 60_000) % 1440
  return rule.quietHours?.some(({ startMinuteUtc: start, endMinuteUtc: end }) =>
    start < end ? start <= minute && minute < end : minute >= start || minute < end,
  ) ?? false
}

/**
 * Feed only authorized measurements. Persist state separately for each site and rule,
 * and reset it when a rule's metric or evaluation settings change.
 * Samples advance duration, while clock-only evaluations can release a qualified,
 * still-fresh transition once quiet hours and maintenance have ended.
 */
export function evaluateAlert(
  rule: AlertRule,
  previous: AlertState | undefined,
  measurement: AlertMeasurement | undefined,
  now: number,
): { state: AlertState; events: AlertEvent[] } {
  validateAlertRule(rule)
  if (!isEpoch(now)) throw new RangeError('Invalid evaluation time')
  if (previous && (
    previous.siteId !== rule.siteId || previous.ruleId !== rule.id || previous.metric !== rule.metric
  )) {
    throw new RangeError('Alert state belongs to a different rule')
  }
  if (previous && now < previous.evaluatedAt) return { state: previous, events: [] }

  const state: AlertState = {
    ...previous,
    siteId: rule.siteId,
    ruleId: rule.id,
    metric: rule.metric,
    evaluatedAt: now,
  }
  if (
    measurement &&
    measurement.siteId === rule.siteId &&
    measurement.metric === rule.metric &&
    isEpoch(measurement.at) &&
    measurement.at <= now &&
    (!state.lastSample || measurement.at > state.lastSample.at)
  ) {
    if (!state.lastSample || measurement.at - state.lastSample.at > rule.maxSampleAgeMs) {
      delete state.qualifyingSince
    }
    state.lastSample = {
      at: measurement.at,
      value: measurement.value !== null && isMetricValue(rule.metric, measurement.value)
        ? measurement.value
        : null,
    }
  }

  const sample = state.lastSample
  const value = sample?.value
  if (!sample || value == null || now - sample.at > rule.maxSampleAgeMs) {
    delete state.qualifyingSince
    return { state, events: [] }
  }
  const qualifies = state.incident ? value <= rule.recoveryThreshold : value >= rule.threshold
  if (!qualifies) {
    delete state.qualifyingSince
    return { state, events: [] }
  }
  state.qualifyingSince ??= sample.at
  const duration = state.incident ? (rule.recoveryDurationMs ?? 0) : rule.durationMs
  if (sample.at - state.qualifyingSince < duration || isSuppressed(rule, now)) {
    return { state, events: [] }
  }

  const kind = state.incident ? 'recovery' : 'breach'
  const incidentId = state.incident?.id ?? JSON.stringify([rule.siteId, rule.id, sample.at])
  const event: AlertEvent = {
    id: kind === 'breach' ? incidentId : JSON.stringify([incidentId, kind]),
    siteId: rule.siteId,
    ruleId: rule.id,
    metric: rule.metric,
    kind,
    at: now,
  }
  delete state.qualifyingSince
  if (kind === 'breach') {
    state.incident = { id: incidentId, acknowledged: false }
  } else {
    delete state.incident
  }
  return { state, events: kind === 'breach' || rule.notifyRecovery !== false ? [event] : [] }
}

export function acknowledgeAlert(state: AlertState, eventId: string): AlertState {
  if (!state.incident || state.incident.id !== eventId || state.incident.acknowledged) return state
  return { ...state, incident: { ...state.incident, acknowledged: true } }
}

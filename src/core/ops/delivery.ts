import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tcpConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

const safeMetrics = [
  'latencyMs', 'lossPercent', 'jitterMs', 'dnsFailure', 'eeroUnreachable', 'gatewayUnreachable'
] as const

export interface AlertDeliveryEvent {
  id: string
  siteId: string
  ruleId: string
  metric: string
  kind: 'breach' | 'recovery'
  at: number
}

export interface DeliveryDestination {
  kind: 'webhook' | 'syslog'
  endpoint: string
}

export interface DeliveryPolicy {
  enabled: boolean
  authorized: boolean
  destination: DeliveryDestination
  allowedDestinations: readonly DeliveryDestination[]
}

export type DeliveryTransport = (
  target: DeliveryDestination,
  body: string,
  signal: AbortSignal
) => Promise<'delivered' | 'retryable' | 'rejected'>

export interface DeliveryOptions {
  getPolicy: (siteId: string) => DeliveryPolicy | undefined | Promise<DeliveryPolicy | undefined>
  signal?: AbortSignal
  allowLoopbackFixtures?: boolean
  transport?: DeliveryTransport
  timeoutMs?: number
  maxAttempts?: number
}

export interface DeliveryResult {
  status: 'delivered' | 'disabled' | 'denied' | 'invalid_destination' | 'invalid_event' | 'failed'
  attempts: number
}

export function validateDestination(
  destination: DeliveryDestination,
  allowLoopback: boolean
): DeliveryDestination | undefined {
  const { kind, endpoint } = destination
  if (!/^[a-z]+:\/\//.test(endpoint) || /[\s\\@?#]/.test(endpoint)) return
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return
  }
  if (url.username || url.password || !url.hostname || url.port === '0') return
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (loopback && !allowLoopback) return
  if (kind === 'webhook') {
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return
  } else if (kind === 'syslog') {
    if (!url.port || (url.pathname !== '' && url.pathname !== '/')) return
    if (url.protocol !== 'tls:' && !(loopback && url.protocol === 'tcp:')) return
  } else {
    return
  }
  return { kind, endpoint: url.href }
}

const nodeTransport: DeliveryTransport = (target, body, signal) => {
  const url = new URL(target.endpoint)
  if (target.kind === 'webhook') {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method: 'POST',
        signal,
        agent: false,
        ...(url.protocol === 'https:' && { rejectUnauthorized: true }),
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
      }, (res) => {
        const status = res.statusCode ?? 0
        res.destroy()
        if (status >= 200 && status < 300) resolve('delivered')
        else resolve(status === 429 || status >= 500 ? 'retryable' : 'rejected')
      })
      req.once('error', reject)
      req.end(body)
    })
  }

  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const options = { host, port: Number(url.port) }
    const secure = url.protocol === 'tls:'
    const socket = secure
      ? tlsConnect({ ...options, rejectUnauthorized: true, servername: host })
      : tcpConnect(options)
    const abort = (): void => { socket.destroy(new Error('Delivery timed out')) }
    signal.addEventListener('abort', abort, { once: true })
    socket.once('close', () => signal.removeEventListener('abort', abort))
    socket.once('error', reject)
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const message = `<134>1 - - mesh-ui - alert - ${body}`
      socket.end(`${Buffer.byteLength(message)} ${message}`, () => {
        socket.destroy()
        resolve('delivered')
      })
    })
  })
}

function boundedInteger(value: number | undefined, fallback: number, maximum: number): number {
  return value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(1, Math.min(Math.floor(value), maximum))
}

async function sendAttempt(
  transport: DeliveryTransport,
  target: DeliveryDestination,
  body: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<'delivered' | 'retryable' | 'rejected'> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'retryable'>((resolve) => {
      timer = setTimeout(() => {
        resolve('retryable')
        controller.abort()
      }, timeoutMs)
    })
    return await Promise.race([timeout, transport(target, body, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal)])
  } catch {
    return 'retryable'
  } finally {
    clearTimeout(timer)
  }
}

export async function deliverAlert(
  event: AlertDeliveryEvent,
  options: DeliveryOptions
): Promise<DeliveryResult> {
  let attempts = 0
  if ((event.kind !== 'breach' && event.kind !== 'recovery') ||
      !safeMetrics.some((metric) => metric === event.metric) ||
      !Number.isSafeInteger(event.at) || event.at < 0) {
    return { status: 'invalid_event', attempts }
  }

  // The recipient gets a fresh delivery identifier shared across retries.
  const body = JSON.stringify({ version: 1, deliveryId: randomUUID(), metric: event.metric, kind: event.kind, at: event.at })
  const transport = options.transport ?? nodeTransport
  const maxAttempts = boundedInteger(options.maxAttempts, 2, 3)
  const timeout = boundedInteger(options.timeoutMs, 3000, 10_000)
  const allowLoopback = options.allowLoopbackFixtures === true
  let originalTarget: DeliveryDestination | undefined
  while (attempts < maxAttempts) {
    if (options.signal?.aborted) return { status: 'denied', attempts }
    const policy = await options.getPolicy(event.siteId)
    if (options.signal?.aborted) return { status: 'denied', attempts }
    if (!policy || policy.enabled !== true) return { status: 'disabled', attempts }
    if (policy.authorized !== true) return { status: 'denied', attempts }

    const target = validateDestination(policy.destination, allowLoopback)
    if (!target || !policy.allowedDestinations.some((entry) => {
      const allowed = validateDestination(entry, allowLoopback)
      return allowed?.kind === target.kind && allowed.endpoint === target.endpoint
    })) {
      return { status: 'invalid_destination', attempts }
    }
    if (originalTarget &&
        (target.kind !== originalTarget.kind || target.endpoint !== originalTarget.endpoint)) {
      return { status: 'invalid_destination', attempts }
    }
    originalTarget = { ...target }
    attempts++
    const result = await sendAttempt(transport, target, body, timeout, options.signal)
    if (options.signal?.aborted) return { status: 'denied', attempts }
    if (result === 'delivered') return { status: 'delivered', attempts }
    if (result === 'rejected') break
  }
  return { status: 'failed', attempts }
}

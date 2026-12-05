import { createServer } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { deliverAlert, type DeliveryPolicy, type DeliveryTransport } from './delivery'

const event = {
  id: 'private-event',
  siteId: 'private-site',
  ruleId: 'private-rule',
  metric: 'latencyMs',
  kind: 'breach' as const,
  at: 123,
  deviceLabel: 'private-device',
  session: 'private-session'
}

const destination = { kind: 'webhook' as const, endpoint: 'https://sink.example.invalid/alerts' }
const enabled: DeliveryPolicy = {
  enabled: true,
  authorized: true,
  destination,
  allowedDestinations: [destination]
}

describe('alert delivery', () => {
  it('defaults off and checks authorization for the event site on each attempt', async () => {
    const transport = vi.fn<DeliveryTransport>().mockResolvedValue('retryable')
    const lookup = vi.fn(() => undefined)
    expect(await deliverAlert(event, { getPolicy: lookup, transport })).toEqual({
      status: 'disabled', attempts: 0
    })
    expect(lookup).toHaveBeenCalledWith(event.siteId)
    expect(await deliverAlert(event, {
      getPolicy: (site) => site === 'other-site' ? enabled : { ...enabled, authorized: false },
      transport
    })).toEqual({ status: 'denied', attempts: 0 })
    expect(transport).not.toHaveBeenCalled()
    const revoked = vi.fn().mockReturnValueOnce(enabled).mockReturnValue({ ...enabled, authorized: false })
    expect(await deliverAlert(event, { getPolicy: revoked, transport })).toEqual({
      status: 'denied', attempts: 1
    })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it.each([
    'https://user:secret@sink.example.invalid/alerts',
    'https://sink.example.invalid/alerts?token=secret',
    'https://sink.example.invalid/alerts#secret',
    'http://sink.example.invalid/alerts',
    'https://127.0.0.1/alerts',
    'file:///tmp/alerts'
  ])('rejects malformed or unsafe endpoints even when listed', async (endpoint) => {
    const target = { ...destination, endpoint }
    const transport = vi.fn<DeliveryTransport>()
    expect(await deliverAlert(event, {
      getPolicy: () => ({ ...enabled, destination: target, allowedDestinations: [target] }),
      transport
    })).toEqual({ status: 'invalid_destination', attempts: 0 })
    expect(transport).not.toHaveBeenCalled()
  })

  it('requires an exact kind and endpoint and forbids changing destination on retry', async () => {
    const replacement = { ...destination, endpoint: 'https://sink.example.invalid/other' }
    const transport = vi.fn<DeliveryTransport>().mockResolvedValue('retryable')
    expect(await deliverAlert(event, {
      getPolicy: () => ({ ...enabled, destination: replacement }),
      transport
    })).toEqual({ status: 'invalid_destination', attempts: 0 })
    expect(await deliverAlert(event, {
      getPolicy: vi.fn().mockReturnValueOnce(enabled).mockReturnValue({
        ...enabled, destination: replacement, allowedDestinations: [replacement]
      }),
      transport
    })).toEqual({ status: 'invalid_destination', attempts: 1 })
  })

  it('projects safe fields and caps retries without returning transport errors', async () => {
    const transport = vi.fn<DeliveryTransport>().mockRejectedValue(new Error('private-transport-url'))
    expect(await deliverAlert(event, {
      getPolicy: () => enabled, transport, maxAttempts: 500
    })).toEqual({ status: 'failed', attempts: 3 })
    expect(transport).toHaveBeenCalledTimes(3)
    const bodies = transport.mock.calls.map(([, body]) => body)
    expect(new Set(bodies).size).toBe(1)
    expect(JSON.parse(bodies[0] ?? '')).toEqual({
      version: 1,
      deliveryId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      kind: 'breach',
      metric: 'latencyMs',
      at: 123
    })
    expect(await deliverAlert({ ...event, metric: 'private-metric' }, {
      getPolicy: () => enabled, transport
    })).toEqual({ status: 'invalid_event', attempts: 0 })
  })

  it('bounds a hung transport and aborts each attempt', async () => {
    const signals: AbortSignal[] = []
    const transport: DeliveryTransport = (_target, _body, signal) => {
      signals.push(signal)
      return new Promise(() => {})
    }
    expect(await deliverAlert(event, {
      getPolicy: () => enabled, transport, timeoutMs: 5, maxAttempts: 2
    })).toEqual({ status: 'failed', attempts: 2 })
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  })

  it('posts to the enabled loopback webhook and does not follow redirects', async ({ skip }) => {
    const paths: string[] = []
    let body = ''
    const server = createServer((request, response) => {
      paths.push(request.url ?? '')
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        response.writeHead(302, { location: '/redirect' }).end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve)
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EPERM' || error.code === 'EACCES') {
        skip('The sandbox forbids binding the loopback fixture')
        return
      }
      throw error
    })
    try {
      const port = (server.address() as AddressInfo).port
      const target = { ...destination, endpoint: `http://127.0.0.1:${port}/alerts` }
      expect(await deliverAlert(event, {
        getPolicy: () => ({ ...enabled, destination: target, allowedDestinations: [target] }),
        allowLoopbackFixtures: true
      })).toEqual({ status: 'failed', attempts: 1 })
      expect(paths).toEqual(['/alerts'])
      expect(JSON.parse(body)).toMatchObject({ metric: 'latencyMs', kind: 'breach' })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('sends octet-counted syslog to the enabled loopback TCP sink', async ({ skip }) => {
    let received = Buffer.alloc(0)
    const server = createTcpServer((socket) => {
      socket.on('data', (chunk) => { received = Buffer.concat([received, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]) })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve)
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EPERM' || error.code === 'EACCES') {
        skip('The sandbox forbids binding the loopback fixture')
        return
      }
      throw error
    })
    try {
      const port = (server.address() as AddressInfo).port
      const target = { kind: 'syslog' as const, endpoint: `tcp://127.0.0.1:${port}` }
      expect(await deliverAlert({ ...event, kind: 'recovery' }, {
        getPolicy: () => ({ ...enabled, destination: target, allowedDestinations: [target] }),
        allowLoopbackFixtures: true
      })).toEqual({ status: 'delivered', attempts: 1 })
      await vi.waitFor(() => expect(received.length).toBeGreaterThan(0))
      const index = received.indexOf(' ')
      const message = received.subarray(index + 1)
      expect(Number(received.subarray(0, index).toString())).toBe(message.length)
      expect(message.toString()).toMatch(/^<134>1 - - mesh-ui - alert - /)
      expect(message.toString()).toContain('"kind":"recovery"')
      expect(message.toString()).not.toContain('private-')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

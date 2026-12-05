import { describe, expect, it, vi } from 'vitest'
import { createUniFiReader } from './unifi'

const origin = 'https://console.example.test:8443'
const siteId = '12345678-1234-1234-1234-123456789abc'
const otherId = '87654321-4321-4321-4321-cba987654321'
const prefix = '/proxy/network/integration/v1/sites'
const key = 'synthetic-private-key'
const page = (data: unknown[], offset = 0, totalCount = data.length) =>
  Response.json({ data, offset, totalCount, count: data.length, limit: 25 })

describe('UniFi reader', () => {
  it('verifies paginated membership before reading projected inventory', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname === prefix) {
        return url.searchParams.get('offset') === '0'
          ? page([{ id: otherId }], 0, 2)
          : page([{ id: siteId }], 1, 2)
      }
      if (url.pathname.endsWith('/devices')) {
        return page([{
          id: otherId, name: 'Lab switch', model: 'USW', state: 'FUTURE_STATE',
          firmwareVersion: null, features: ['switching'], interfaces: { undocumented: true },
          ipAddress: '192.0.2.10', macAddress: '02:00:00:00:00:00',
        }])
      }
      return page([{ id: siteId, name: 'Lab client', type: 'FUTURE_TYPE', ipAddress: '192.0.2.20' }])
    })
    const reader = createUniFiReader({ origin, readKey: async () => key, fetch })
    expect(await reader.readSite(siteId.toUpperCase())).toEqual({
      devices: { state: 'available', value: [{
        id: otherId, name: 'Lab switch', model: 'USW', state: 'FUTURE_STATE',
        features: ['switching'], interfaces: null,
      }] },
      clients: { state: 'available', value: [{ id: siteId, name: 'Lab client', type: 'FUTURE_TYPE', connectedAt: null }] },
    })
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${origin}${prefix}?offset=0&limit=25`,
      `${origin}${prefix}?offset=1&limit=25`,
      `${origin}${prefix}/${siteId}/devices?offset=0&limit=25`,
      `${origin}${prefix}/${siteId}/clients?offset=0&limit=25`,
    ])
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({
        method: 'GET', redirect: 'error', headers: { Accept: 'application/json', 'X-API-Key': key },
        signal: expect.any(AbortSignal),
      })
    }
  })

  it('rechecks membership and restricts reads to a listed UUID', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(page([{ id: siteId }]))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([{ id: otherId }]))
    const reader = createUniFiReader({ origin, readKey: async () => key, fetch })
    expect((await reader.readSite(siteId)).devices.state).toBe('available')
    const unavailable = { state: 'unavailable', reason: 'site_unavailable' }
    expect(await reader.readSite(siteId)).toEqual({ devices: unavailable, clients: unavailable })
    expect(await reader.readSite('../devices')).toEqual({ devices: unavailable, clients: unavailable })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it.each([[403, 'access_denied'], [429, 'rate_limited']] as const)(
    'retains the available feed on HTTP %i and drops error data', async (status, reason) => {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(page([{ id: siteId }]))
        .mockResolvedValueOnce(new Response(key, { status }))
        .mockResolvedValueOnce(page([]))
      const reader = createUniFiReader({ origin, readKey: async () => key, fetch })
      expect(await reader.readSite(siteId)).toEqual({
        devices: { state: 'unavailable', reason },
        clients: { state: 'available', value: [] },
      })
    },
  )

  it.each([
    () => page([], 0, 1),
    () => page([{ id: siteId }], 2, 3),
    () => page([{ id: siteId }], 0, 1001),
    () => page([{ id: key }]),
    () => page([{ id: siteId }, { id: siteId.toUpperCase() }]),
    () => new Response(' '.repeat(256 * 1024 + 1)),
    () => new Response(key),
  ])('stops on malformed pagination or records', async (invalidPage) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(invalidPage())
    const reader = createUniFiReader({ origin, readKey: async () => key, fetch })
    expect((await reader.readSite(siteId)).devices).toEqual({
      state: 'unavailable', reason: 'invalid_response',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('drops a projected response that echoes the credential', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(page([{ id: siteId }]))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([{ id: siteId, name: `Echo: ${key}`, type: 'WIRED' }]))
    const reader = createUniFiReader({ origin, readKey: async () => key, fetch })
    expect(await reader.readSite(siteId)).toEqual({
      devices: { state: 'available', value: [] },
      clients: { state: 'unavailable', reason: 'invalid_response' },
    })
  })

  it.each([
    'http://console.example.test', 'https://user:pass@console.example.test',
    'https://console.example.test/admin', 'https://console.example.test/?',
    'https://console.example.test/#', 'https://console.example.test/a/..',
  ])('rejects unusable origin %s before reading credentials', async (invalidOrigin) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const readKey = vi.fn(async () => key)
    const reader = createUniFiReader({ origin: invalidOrigin, readKey, fetch })
    expect((await reader.readSite(siteId)).devices).toEqual({
      state: 'unavailable', reason: 'unreachable',
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(readKey).not.toHaveBeenCalled()
  })

  it('sanitizes TLS or redirect errors and credential-store failures', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error(key))
    const reader = createUniFiReader({ origin, readKey: async () => key, fetch })
    expect((await reader.readSite(siteId)).devices).toEqual({
      state: 'unavailable', reason: 'unreachable',
    })
    const missing = createUniFiReader({ origin, readKey: async () => { throw new Error(key) }, fetch })
    expect((await missing.readSite(siteId)).devices).toEqual({
      state: 'unavailable', reason: 'missing_credentials',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

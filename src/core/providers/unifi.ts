import { z } from 'zod'

type Unavailable = {
  state: 'unavailable'
  reason:
    | 'missing_credentials'
    | 'access_denied'
    | 'site_unavailable'
    | 'unsupported'
    | 'rate_limited'
    | 'unreachable'
    | 'cancelled'
    | 'invalid_response'
}

export type UniFiFeed<T> = { state: 'available'; value: T } | Unavailable

export interface UniFiSiteRead {
  devices: UniFiFeed<UniFiDevice[]>
  clients: UniFiFeed<UniFiClient[]>
}

const id = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
const label = z.string().max(256)
const tags = z.array(label).max(64).nullish().catch(null).transform((value) => value ?? null)
const siteSchema = z.object({ id })
const deviceSchema = z.object({
  id,
  name: label,
  model: label,
  state: label,
  firmwareVersion: label.nullish().transform((version) => version ?? undefined),
  features: tags,
  interfaces: tags,
})
const clientSchema = z.object({
  id,
  name: label,
  type: label,
  connectedAt: z.iso.datetime({ offset: true }).nullish().catch(null).transform((value) => value ?? null),
})

export type UniFiDevice = z.infer<typeof deviceSchema>
export type UniFiClient = z.infer<typeof clientSchema>

const prefix = '/proxy/network/integration/v1/sites'
const pageSize = 25
const maxPages = 40
const timeoutMs = 5_000
const siteReadTimeoutMs = 15_000
const maxResponseBytes = 256 * 1024
const integer = z.number().int().nonnegative()
const envelope = z.object({
  offset: integer,
  limit: integer.min(1).max(pageSize),
  count: integer.max(pageSize),
  totalCount: integer.max(pageSize * maxPages),
  data: z.array(z.unknown()).max(pageSize),
})

function canonicalOrigin(input: string): string | undefined {
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(input)) return undefined
  try {
    const url = new URL(input)
    return url.origin
  } catch {
    return undefined
  }
}

function unavailable(reason: Unavailable['reason']): Unavailable {
  return { state: 'unavailable', reason }
}

function bothUnavailable(feed: Unavailable): UniFiSiteRead {
  return { devices: feed, clients: feed }
}

function responseFailure(status: number): Unavailable {
  if (status === 401 || status === 403) return unavailable('access_denied')
  if (status === 429) return unavailable('rate_limited')
  if (status === 404 || status === 405 || status === 501) return unavailable('unsupported')
  return unavailable('unreachable')
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing response body')
  const decoder = new TextDecoder()
  let size = 0
  let body = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(body + decoder.decode())
      size += value.byteLength
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => undefined)
        throw new Error('Response body exceeds limit')
      }
      body += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export function createUniFiReader(options: {
  origin: string
  readKey: () => Promise<string | null>
  fetch?: typeof fetch
}): { readSite(siteId: string, signal?: AbortSignal): Promise<UniFiSiteRead> } {
  const origin = canonicalOrigin(options.origin)
  const request = options.fetch ?? globalThis.fetch

  async function list<T extends { id: string }>(
    path: string,
    key: string,
    schema: z.ZodType<T>,
    siteReadSignal: AbortSignal,
  ): Promise<UniFiFeed<T[]>> {
    const items: T[] = []
    const seen = new Set<string>()
    let total: number | undefined
    for (let page = 0; page < maxPages; page += 1) {
      if (siteReadSignal.aborted) return unavailable('unreachable')
      const offset = items.length
      const signal = AbortSignal.any([siteReadSignal, AbortSignal.timeout(timeoutMs)])
      let response: Response
      try {
        response = await request(`${origin}${path}?offset=${offset}&limit=${pageSize}`, {
          method: 'GET',
          redirect: 'error',
          headers: { Accept: 'application/json', 'X-API-Key': key },
          signal,
        })
      } catch {
        return unavailable('unreachable')
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return responseFailure(response.status)
      }
      let json: unknown
      try {
        json = await readJson(response)
      } catch {
        return unavailable(signal.aborted ? 'unreachable' : 'invalid_response')
      }
      const result = envelope.safeParse(json)
      if (!result.success) return unavailable('invalid_response')
      const body = result.data
      total ??= body.totalCount
      if (
        body.offset !== offset || body.count !== body.data.length ||
        body.count > body.limit || body.totalCount !== total || offset + body.count > total ||
        (body.count === 0 && offset < total)
      ) return unavailable('invalid_response')

      const rows = z.array(schema).safeParse(body.data)
      if (!rows.success) return unavailable('invalid_response')
      if (JSON.stringify(rows.data).includes(JSON.stringify(key).slice(1, -1))) {
        return unavailable('invalid_response')
      }
      for (const row of rows.data) {
        const normalizedId = row.id.toLowerCase()
        if (seen.has(normalizedId)) return unavailable('invalid_response')
        seen.add(normalizedId)
        items.push({ ...row, id: normalizedId })
      }
      if (items.length === total) return { state: 'available', value: items }
    }
    return unavailable('invalid_response')
  }

  return {
    async readSite(siteId, signal) {
      const cancelled = () => bothUnavailable(unavailable('cancelled'))
      if (signal?.aborted) return cancelled()
      if (!origin) return bothUnavailable(unavailable('unreachable'))
      if (!id.safeParse(siteId).success) return bothUnavailable(unavailable('site_unavailable'))

      let key: string | null
      try {
        key = await options.readKey()
      } catch {
        return bothUnavailable(unavailable('missing_credentials'))
      }
      if (signal?.aborted) return cancelled()
      if (!key || !key.trim() || /[^\x21-\x7e]/.test(key)) {
        return bothUnavailable(unavailable('missing_credentials'))
      }

      const timeout = AbortSignal.timeout(siteReadTimeoutMs)
      const siteReadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      const sites = await list(prefix, key, siteSchema, siteReadSignal)
      if (signal?.aborted) return cancelled()
      if (sites.state === 'unavailable') return bothUnavailable(sites)
      const normalizedId = siteId.toLowerCase()
      if (!sites.value.some((site) => site.id === normalizedId)) {
        return bothUnavailable(unavailable('site_unavailable'))
      }

      const path = `${prefix}/${normalizedId}`
      const [devices, clients] = await Promise.all([
        list(`${path}/devices`, key, deviceSchema, siteReadSignal),
        list(`${path}/clients`, key, clientSchema, siteReadSignal),
      ])
      return signal?.aborted ? cancelled() : { devices, clients }
    },
  }
}

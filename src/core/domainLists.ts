export const MAX_DOMAIN_LIST_TEXT_LENGTH = 256_000
export const MAX_DOMAIN_LIST_ROWS = 1_000
const MAX_REFERENCE_ROWS = 10_000
const MAX_RAW_DOMAIN_LENGTH = 1_024
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export type DomainListPreviewRow = {
  line: number
  input: string
  domain: string | null
  disposition: 'add' | 'duplicate' | 'existing' | 'conflict' | 'invalid'
  reason: string
}

export type DomainListPreview = {
  rows: DomainListPreviewRow[]
  error: string | null
}

function normalizeDomain(input: string): string | null {
  if (input.length > MAX_RAW_DOMAIN_LENGTH) return null
  const value = input.trim()
  // Reject URL delimiters before conversion. The URL parser can discard a path
  // or interpret the host as an alternate spelling of an IPv4 address.
  if (/\s|[^\u0080-\uFFFFa-z0-9.-]/i.test(value)) {
    return null
  }

  let domain: string
  try {
    domain = new URL(`http://${value}`).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return null
  }
  const labels = domain.split('.')
  if (domain.length > 253 || labels.length < 2 || /^\d+(?:\.\d+){3}$/.test(domain)) return null
  if (!labels.every((label) => DNS_LABEL.test(label))) return null
  return domain
}

function normalizedDomains(inputs: readonly string[]): Set<string> {
  const domains = new Set<string>()
  for (const input of inputs) {
    const domain = normalizeDomain(input)
    if (domain) domains.add(domain)
  }
  return domains
}

export function previewDomainList({
  text,
  existing = [],
  opposite = [],
}: {
  text: string
  existing?: readonly string[]
  opposite?: readonly string[]
}): DomainListPreview {
  if (text.length > MAX_DOMAIN_LIST_TEXT_LENGTH) {
    return { rows: [], error: `Use at most ${MAX_DOMAIN_LIST_TEXT_LENGTH} characters.` }
  }
  if (existing.length > MAX_REFERENCE_ROWS || opposite.length > MAX_REFERENCE_ROWS) {
    return { rows: [], error: `Each reference list can contain at most ${MAX_REFERENCE_ROWS} entries.` }
  }

  const existingDomains = normalizedDomains(existing)
  const oppositeDomains = normalizedDomains(opposite)
  const seen = new Set<string>()
  const rows: DomainListPreviewRow[] = []

  for (const [index, input] of text.split(/\r\n?|\n/).entries()) {
    if (input.trim() === '') continue
    if (rows.length === MAX_DOMAIN_LIST_ROWS) {
      return { rows: [], error: `Use at most ${MAX_DOMAIN_LIST_ROWS} nonblank lines.` }
    }

    const domain = normalizeDomain(input)
    const row = { line: index + 1, input, domain }
    if (!domain) {
      rows.push({ ...row, disposition: 'invalid', reason: 'Enter a plain domain such as example.com.' })
      continue
    }
    if (seen.has(domain)) {
      rows.push({ ...row, disposition: 'duplicate', reason: 'Already entered above.' })
      continue
    }

    seen.add(domain)
    if (oppositeDomains.has(domain)) {
      rows.push({ ...row, disposition: 'conflict', reason: 'Already on the opposite list.' })
    } else if (existingDomains.has(domain)) {
      rows.push({ ...row, disposition: 'existing', reason: 'Already on this list.' })
    } else {
      rows.push({ ...row, disposition: 'add', reason: 'Ready to add.' })
    }
  }

  return { rows, error: null }
}

/** Export normalized, unique domains in first-seen order. Invalid entries are omitted. */
export function exportDomainList(domains: readonly string[]): string {
  if (domains.length > MAX_REFERENCE_ROWS) {
    throw new RangeError(`Export accepts at most ${MAX_REFERENCE_ROWS} source entries.`)
  }
  const normalized = normalizedDomains(domains)
  if (normalized.size > MAX_DOMAIN_LIST_ROWS) {
    throw new RangeError(`Export supports at most ${MAX_DOMAIN_LIST_ROWS} unique valid domains.`)
  }
  return [...normalized].join('\n')
}

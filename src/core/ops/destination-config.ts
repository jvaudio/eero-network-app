import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { validateDestination, type DeliveryDestination } from './delivery'

const maxBytes = 16 * 1024
const maxDestinations = 32
const maxEndpointLength = 2048

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the operator's independent allowlist. Any invalid entry disables the entire file. */
export async function loadOperationsDestinations(
  file: string,
  options?: { allowLoopbackFixtures?: boolean }
): Promise<readonly DeliveryDestination[]> {
  try {
    const original = await lstat(file)
    if (!original.isFile()) return []
    const handle = await open(file, constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    let document: unknown
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.dev !== original.dev || info.ino !== original.ino ||
          info.size > maxBytes) return []
      if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) return []

      // Bound the read even if the file grows after the size check.
      const buffer = Buffer.alloc(maxBytes + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset > maxBytes) return []
      document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)))
    } finally {
      await handle.close()
    }

    if (!isObject(document) || Object.keys(document).length !== 2 || document.version !== 1 ||
        !Array.isArray(document.destinations) || document.destinations.length > maxDestinations) return []

    const allowed: DeliveryDestination[] = []
    const seen = new Set<string>()
    for (const entry of document.destinations as unknown[]) {
      if (!isObject(entry) || Object.keys(entry).length !== 2 ||
          (entry.kind !== 'webhook' && entry.kind !== 'syslog') ||
          typeof entry.endpoint !== 'string' || entry.endpoint.length > maxEndpointLength) return []
      // Match the written host for plaintext fixtures before URL parsing normalizes IP aliases.
      if (/^(?:http|tcp):/.test(entry.endpoint) &&
          !/^(?:http|tcp):\/\/(?:127\.0\.0\.1|\[::1\])(?=[:/]|$)/.test(entry.endpoint)) return []
      const target = validateDestination(
        { kind: entry.kind, endpoint: entry.endpoint }, options?.allowLoopbackFixtures === true
      )
      if (!target) return []
      const key = JSON.stringify(target)
      if (seen.has(key)) return []
      seen.add(key)
      allowed.push(target)
    }
    return allowed
  } catch {
    return []
  }
}

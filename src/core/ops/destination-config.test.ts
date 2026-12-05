import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadOperationsDestinations } from './destination-config'

const webhook = { kind: 'webhook', endpoint: 'https://alerts.example.invalid/mesh' }
const syslog = { kind: 'syslog', endpoint: 'tls://logs.example.invalid:6514' }

describe('host-local destination allowlist', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mesh-ops-allowlist-'))
    file = join(dir, 'operations-destinations.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const write = (value: unknown) => writeFile(file, JSON.stringify(value), { mode: 0o600 })

  it('defaults off when the file is absent or is a directory', async () => {
    await expect(loadOperationsDestinations(file)).resolves.toEqual([])
    await expect(loadOperationsDestinations(dir)).resolves.toEqual([])
  })

  it('loads the versioned file with HTTPS and TLS destinations', async () => {
    await write({ version: 1, destinations: [webhook, syslog] })
    await expect(loadOperationsDestinations(file)).resolves.toEqual([webhook, syslog])
  })

  it('rejects invalid syntax, invalid schema, and documents over the limits', async () => {
    await writeFile(file, '{', { mode: 0o600 })
    await expect(loadOperationsDestinations(file)).resolves.toEqual([])
    for (const value of [
      { version: 2, destinations: [webhook] },
      { version: 1, destinations: [webhook], extra: true },
      { version: 1, destinations: [webhook, { ...syslog, enabled: true }] },
      { version: 1, destinations: [webhook, { ...syslog, kind: 'unknown' }] },
      { version: 1, destinations: Array.from({ length: 33 }, (_, index) => ({
        ...webhook, endpoint: `${webhook.endpoint}/${index}`
      })) },
      { version: 1, destinations: [{ ...webhook, endpoint: webhook.endpoint + 'x'.repeat(2048) }] }
    ]) {
      await write(value)
      await expect(loadOperationsDestinations(file)).resolves.toEqual([])
    }
    await writeFile(file, JSON.stringify({ version: 1, destinations: [webhook] }) + ' '.repeat(16384))
    await expect(loadOperationsDestinations(file)).resolves.toEqual([])
  })

  it('rejects canonical duplicates and unsafe URLs atomically', async () => {
    for (const endpoint of [
      'https://ALERTS.example.invalid:443/mesh',
      'https://user:secret@alerts.example.invalid/mesh',
      'https://alerts.example.invalid/mesh?token=secret',
      'https://alerts.example.invalid/mesh#secret',
      'http://alerts.example.invalid/mesh'
    ]) {
      await write({ version: 1, destinations: [webhook, { ...webhook, endpoint }] })
      await expect(loadOperationsDestinations(file)).resolves.toEqual([])
    }
  })

  it('permits plaintext only on literal loopback in fixture mode', async () => {
    const http = { ...webhook, endpoint: 'http://127.0.0.1:3000/mesh' }
    const tcp = { ...syslog, endpoint: 'tcp://[::1]:6514' }
    const fixture = { allowLoopbackFixtures: true }
    await write({ version: 1, destinations: [http, tcp] })
    await expect(loadOperationsDestinations(file)).resolves.toEqual([])
    await expect(loadOperationsDestinations(file, fixture)).resolves.toEqual([http, tcp])
    for (const endpoint of ['http://localhost:3000/mesh', 'http://127.1:3000/mesh']) {
      await write({ version: 1, destinations: [{ ...http, endpoint }] })
      await expect(loadOperationsDestinations(file, fixture)).resolves.toEqual([])
    }
  })

  it.skipIf(process.platform === 'win32')('rejects symlinks and group-readable files', async () => {
    await write({ version: 1, destinations: [webhook] })
    const link = join(dir, 'linked-destinations.json')
    await symlink(file, link)
    await expect(loadOperationsDestinations(link)).resolves.toEqual([])
    await chmod(file, 0o640)
    await expect(loadOperationsDestinations(file)).resolves.toEqual([])
  })
})

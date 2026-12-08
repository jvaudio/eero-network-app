import { describe, expect, it } from 'vitest'
import {
  exportDomainList,
  MAX_DOMAIN_LIST_ROWS,
  MAX_DOMAIN_LIST_TEXT_LENGTH,
  previewDomainList,
} from './domainLists'

describe('previewDomainList', () => {
  it('preserves line order and detects normalized existing entries, conflicts, and duplicates', () => {
    const result = previewDomainList({
      text: ' Example.COM. \r\n\r\nNEW.Example\nnew.example\rblocked.example\nEXAMPLE.com',
      existing: ['example.com', 'BLOCKED.example'],
      opposite: ['blocked.example.'],
    })

    expect(result.error).toBeNull()
    expect(result.rows.map(({ line, domain, disposition }) => [line, domain, disposition])).toEqual([
      [1, 'example.com', 'existing'],
      [3, 'new.example', 'add'],
      [4, 'new.example', 'duplicate'],
      [5, 'blocked.example', 'conflict'],
      [6, 'example.com', 'duplicate'],
    ])
    expect(result.rows[0]?.input).toBe(' Example.COM. ')
    expect(result.rows.every(({ reason }) => reason.length > 0)).toBe(true)
  })

  it('converts Unicode names to canonical ASCII and recognizes their existing ASCII form', () => {
    const result = previewDomainList({
      text: 'BÜCHER。example．\nxn--bcher-kva.example',
      existing: ['xn--bcher-kva.example'],
    })

    expect(result.rows.map(({ domain, disposition }) => [domain, disposition])).toEqual([
      ['xn--bcher-kva.example', 'existing'],
      ['xn--bcher-kva.example', 'duplicate'],
    ])
  })

  it('parses hosts and basic ad-block rules without flattening exceptions or qualified rules', () => {
    const result = previewDomainList({
      importRules: true,
      text: '[Adblock Plus 2.0]\n! Title\n0.0.0.0 Ads.Example track.example # note\n::1 localhost\n||ads.example^\n||banner.example^\n@@||except.example^\n||scope.example^$third-party\nsite.example##.banner\n||site.example/path^',
      opposite: ['track.example'],
    })
    expect(result.rows.map(({ line, domain, disposition }) => [line, domain, disposition])).toEqual([
      [1, null, 'ignored'], [2, null, 'ignored'], [3, 'ads.example', 'add'], [3, 'track.example', 'conflict'],
      [4, null, 'ignored'], [5, 'ads.example', 'duplicate'], [6, 'banner.example', 'add'],
      [7, null, 'invalid'], [8, null, 'invalid'], [9, null, 'invalid'], [10, null, 'invalid'],
    ])
    expect(previewDomainList({ text: '||banner.example^' }).rows[0]?.disposition).toBe('invalid')
    expect(previewDomainList({ importRules: true, text: `:: ${Array(MAX_DOMAIN_LIST_ROWS + 1).fill('ads.example').join(' ')}` }))
      .toMatchObject({ rows: [], error: expect.any(String) })
  })

  it.each([
    'https://example.com', 'example.com/path', 'example.com?x', 'example.com:443',
    'example.com other.example', '*.example.com', '127.0.0.1', '0x7f.1', '::1',
    'no-dots', '-bad.example', 'bad-.example', 'bad_label.example', 'bad..example',
    'bad.example..', 'example.com%2f', 'example.com＠elsewhere.example',
    `${'a'.repeat(64)}.example`, Array(4).fill('a'.repeat(63)).join('.'),
  ])('rejects %s', (value) => {
    expect(previewDomainList({ text: value }).rows).toMatchObject([
      { line: 1, input: value, domain: null, disposition: 'invalid' },
    ])
  })

  it('rejects oversized input without returning a partial preview', () => {
    expect(previewDomainList({ text: 'x'.repeat(MAX_DOMAIN_LIST_TEXT_LENGTH + 1) })).toMatchObject({
      rows: [],
      error: expect.any(String),
    })
    const text = 'example.com\n'.repeat(MAX_DOMAIN_LIST_ROWS)
    expect(previewDomainList({ text }).rows).toHaveLength(MAX_DOMAIN_LIST_ROWS)
    expect(previewDomainList({ text: text + 'overflow.example' })).toMatchObject({
      rows: [],
      error: expect.any(String),
    })
    expect(previewDomainList({ text: ' \n\t\r\n' })).toEqual({ rows: [], error: null })
  })
})

describe('exportDomainList', () => {
  it('exports unique valid entries in pasteable first-seen order', () => {
    const text = exportDomainList([
      ' Another.Example.', 'https://first.example', 'Bücher.example',
      'another.example', 'xn--bcher-kva.example', '123.1',
    ])
    expect(text).toBe('another.example\nxn--bcher-kva.example')
    expect(previewDomainList({ text }).rows.map(({ disposition }) => disposition)).toEqual(['add', 'add'])
    expect(exportDomainList([])).toBe('')
  })

  it('rejects an export that would exceed the preview row limit', () => {
    const inputs = Array.from({ length: MAX_DOMAIN_LIST_ROWS + 1 }, (_, i) => `d${i}.example`)
    expect(() => exportDomainList(inputs)).toThrow(RangeError)
  })
})

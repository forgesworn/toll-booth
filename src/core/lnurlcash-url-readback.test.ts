// A URL is read back before any part of it is changed. The parser's own
// output can name a host it cannot read again; that is stubbed here.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { lookupNote, meltNote, noteUrlWith, rotateNote } from './lnurlcash-compat.js'

const RealURL = URL
const UNREADABLE = '#unreadable'

/** Parses, but writes an href that the next parse refuses. */
class UnreadableHostURL extends RealURL {
  constructor(input: string | URL, base?: string | URL) {
    const text = String(input)
    if (text.endsWith(UNREADABLE)) throw new TypeError('Invalid URL')
    super(text.replace('bad-host', 'good-host'), base)
  }
  override get href(): string {
    return super.href.replace('good-host', 'bad-host') + UNREADABLE
  }
}

const K1 = 'a'.repeat(64)
const NOTE = `https://bad-host.example/w?k1=${K1}`
const CALLBACK = 'https://bad-host.example/cb'

function spyOnSetters() {
  return [
    vi.spyOn(URLSearchParams.prototype, 'set'),
    vi.spyOn(URLSearchParams.prototype, 'append'),
    vi.spyOn(URLSearchParams.prototype, 'delete'),
  ]
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('URLs are read back before their parts are changed', () => {
  it('noteUrlWith refuses a URL that cannot be read back, changing nothing', () => {
    vi.stubGlobal('URL', UnreadableHostURL)
    const spies = spyOnSetters()
    expect(() => noteUrlWith(NOTE, 'b'.repeat(64), 21_000)).toThrow(TypeError)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('lookupNote refuses it before any request is made', async () => {
    vi.stubGlobal('URL', UnreadableHostURL)
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const spies = spyOnSetters()
    await expect(lookupNote(NOTE, { timeoutMs: 1_000 })).rejects.toThrow(TypeError)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rotateNote reports an invalid callback URL', async () => {
    vi.stubGlobal('URL', UnreadableHostURL)
    const spies = spyOnSetters()
    await expect(rotateNote(CALLBACK, K1, { timeoutMs: 1_000 })).rejects.toThrow(/invalid callback URL/)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('meltNote reports an invalid callback URL', async () => {
    vi.stubGlobal('URL', UnreadableHostURL)
    const spies = spyOnSetters()
    await expect(meltNote(CALLBACK, K1, 'lnbc1', { timeoutMs: 1_000 })).rejects.toThrow(/invalid callback URL/)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('leaves the output for an ordinary URL unchanged', () => {
    const out = noteUrlWith(`https://m.example/w?k1=${K1}&sig=old&amount=5`, 'b'.repeat(64), 21_000)
    expect(out).toBe(`https://m.example/w?k1=${'b'.repeat(64)}&amount=21000`)
  })
})

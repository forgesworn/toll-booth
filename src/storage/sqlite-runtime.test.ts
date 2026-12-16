import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { paymentSimulator } from '../backends/simulator.js'
import { Booth } from '../booth.js'
import { doctor } from '../doctor.js'
import { memoryStorage } from './memory.js'
import { sqliteStorage } from './sqlite.js'

// Loading the native binding on an incompatible Node can terminate the process.
vi.mock('better-sqlite3', () => ({ default: vi.fn() }))

const config = {
  adapter: 'web-standard' as const, backend: paymentSimulator(), strictPricing: true,
  rootKey: randomBytes(32).toString('hex'), pricing: { '/read': 1 }, upstream: 'https://fixture.invalid',
}
const napi = Object.getOwnPropertyDescriptor(process.versions, 'napi')!
beforeEach(() => {
  Object.defineProperty(process.versions, 'napi', { ...napi, value: '9' })
})
afterEach(() => {
  Object.defineProperty(process.versions, 'napi', napi)
  vi.clearAllMocks()
})

it('rejects SQLite before opening a file or silently switching storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-runtime-'))
  try {
    const path = join(dir, 'private.db')
    const message = /SQLite requires Node-API 10.*22\.14.*23\.6/
    expect(() => sqliteStorage()).toThrow(message)
    expect(() => sqliteStorage({ path })).toThrow(message)
    expect(() => new Booth(config)).toThrow(message)
    expect(() => new Booth({ ...config, dbPath: path })).toThrow(message)
    expect(Database).not.toHaveBeenCalled()
    expect(existsSync(path)).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('reports a storage failure for existing, new and in-memory SQLite databases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-doctor-runtime-'))
  try {
    const path = join(dir, 'existing.db')
    writeFileSync(path, '')
    for (const dbPath of [path, join(dir, 'new.db'), ':memory:', undefined]) {
      const checks = await doctor({ ...config, dbPath })
      expect(checks.filter(c => !c.ok).map(c => c.name)).toEqual(['storage'])
    }
    expect(Database).not.toHaveBeenCalled()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('allows explicit memory storage and keeps doctor isolated from that store', async () => {
  const storage = memoryStorage()
  const booth = new Booth({ ...config, storage })
  try {
    const close = vi.spyOn(storage, 'close')
    expect((await doctor({ ...config, storage })).every(c => c.ok)).toBe(true)
    const stats = await doctor({ ...config, storage, persistStats: true })
    expect(stats.filter(c => !c.ok).map(c => c.name)).toEqual(['configuration'])
    expect(close).not.toHaveBeenCalled()
    expect(Database).not.toHaveBeenCalled()
  } finally { booth.close() }
})

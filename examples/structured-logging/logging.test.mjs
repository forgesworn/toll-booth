import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('the entire output contains only event names and timestamps', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url))], {
    encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(events.map(row => row.event), ['challenge', 'payment', 'request'])
  for (const row of events) {
    assert.deepEqual(Object.keys(row).sort(), ['event', 'timestamp'])
    assert.equal(new Date(row.timestamp).toISOString(), row.timestamp)
  }
})

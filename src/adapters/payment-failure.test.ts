// src/adapters/payment-failure.test.ts
//
// A rail can fail after the payer's money has moved (a credit write after a
// mint swap or an on-chain settlement). The adapters must answer with a
// server error, never a fresh payment offer, and must not log the message.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import type { TollBoothEngine } from '../core/toll-booth.js'
import { createExpressMiddleware } from './express.js'
import { createWebStandardMiddleware } from './web-standard.js'

const SECRET = 'secret-in-message'
const engine = {
  handle: async () => { throw new Error(`disk I/O error near ${SECRET}`) },
} as unknown as TollBoothEngine

function expectServerError(status: number, headers: Headers, body: unknown, logged: string) {
  expect(status).toBe(500)
  expect(body).toEqual({ error: 'Payment could not be completed' })
  for (const name of ['www-authenticate', 'payment-required', 'x-cashu', 'x-lnurlcash']) {
    expect(headers.get(name)).toBeNull()
  }
  expect(logged).toMatch(/Payment handling failed/)
  expect(logged).not.toContain(SECRET)
}

describe('payment failure after money moved', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('Express answers 500 and keeps the error message out of the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = express()
    app.use(createExpressMiddleware({ engine, upstream: 'http://127.0.0.1:9' }))
    const server = createServer(app)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api`)
      expectServerError(res.status, res.headers, await res.json(), error.mock.calls.flat().map(String).join(' '))
    } finally {
      server.close()
    }
  })

  it('Web Standard answers 500 and keeps the error message out of the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const handler = createWebStandardMiddleware({ engine, upstream: 'http://127.0.0.1:9' })
    const res = await handler(new Request('https://api.example.org/api'))
    expectServerError(res.status, res.headers, await res.json(), error.mock.calls.flat().map(String).join(' '))
  })
})

// src/adapters/payment-failure.test.ts
//
// A rail can fail after the payer's money has moved (a credit write after a
// mint swap or an on-chain settlement). The adapters must answer with a
// server error, never a fresh payment offer, and must not log the message.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createHonoTollBooth } from './hono.js'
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
  expect(headers.get('cache-control')).toContain('no-store')
  expect(logged).toBe('[toll-booth] Payment handling failed')
  expect(logged).not.toContain(SECRET)
}

describe('payment failure after money moved', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('Hono handles the failure without sending the original error to its default logger', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono()
    const origin = 'https://client.example.org'
    app.use('*', cors({ origin, credentials: true }))
    app.use('*', async (c, next) => {
      c.header('Cache-Control', 'public, max-age=60')
      c.header('Vary', 'Accept')
      await next()
    })
    app.use('*', createHonoTollBooth({ engine }).authMiddleware)
    const res = await app.request('/api', { headers: { Origin: origin } })
    expect(res.headers.get('access-control-allow-origin')).toBe(origin)
    expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    expect(res.headers.get('vary')).toContain('Accept')
    expect(res.headers.get('vary')).toContain('Origin')
    expectServerError(res.status, res.headers, await res.json(), error.mock.calls.flat().map(String).join(' '))
  })

  it('Hono discards the downstream body and headers on a completion failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cancel = vi.fn()
    const failing = {
      handle: async () => ({ action: 'proxy', paymentHash: 'a'.repeat(64), headers: {} }),
      complete: () => { throw new Error(SECRET) },
    } as unknown as TollBoothEngine
    const app = new Hono()
    const origin = 'https://client.example.org'
    app.use('*', cors({ origin, credentials: true }))
    app.use('*', createHonoTollBooth({ engine: failing }).authMiddleware)
    app.get('/api', () => new Response(new ReadableStream({ cancel }), {
      headers: { 'Content-Length': '900', 'Cache-Control': 'public', 'X-Receipt-Token': SECRET },
    }))
    const res = await app.request('/api', { headers: { Origin: origin } })
    expect(res.headers.get('access-control-allow-origin')).toBe(origin)
    expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    expect(res.headers.get('content-length')).toBeNull()
    expect(res.headers.get('x-receipt-token')).toBeNull()
    expect(cancel).toHaveBeenCalledOnce()
    expectServerError(res.status, res.headers, await res.json(), error.mock.calls.flat().map(String).join(' '))
  })

  it('Web Standard keeps upstream errors out of diagnostics', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(SECRET))
    const pass = { handle: async () => ({ action: 'pass', headers: {} }) } as unknown as TollBoothEngine
    const handler = createWebStandardMiddleware({ engine: pass, upstream: 'https://upstream.example.org' })
    const res = await handler(new Request('https://api.example.org/api'))
    expect(res.status).toBe(502)
    expect(error.mock.calls).toEqual([['[toll-booth] Unexpected error in middleware']])
  })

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

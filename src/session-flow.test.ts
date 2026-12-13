import { simulatedInvoice } from './backends/simulator.js'
import { createHash, randomBytes } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { Booth } from './booth.js'
import { memoryStorage } from './storage/memory.js'

const config = {
  adapter: 'web-standard' as const, rootKey: randomBytes(32).toString('hex'),
  pricing: { '/read': 10 }, strictPricing: true, upstream: 'https://fixture.invalid',
  ietfPayment: { realm: 'test' }, ietfSession: { depositSats: 50, maxDepositSats: 100 },
}
function setup() {
  const invoices = new Map<string, string>()
  const backend = {
    async createInvoice(amountSats: number) {
      const preimage = randomBytes(32)
      const paymentHash = createHash('sha256').update(preimage).digest('hex')
      invoices.set(paymentHash, preimage.toString('hex'))
      return { bolt11: simulatedInvoice(amountSats, paymentHash, 'bc'), paymentHash }
    },
    checkInvoice: async () => ({ paid: false }),
    sendPayment: vi.fn(),
  }
  const storage = memoryStorage()
  return { storage, invoices, backend }
}

describe('Booth sessions', () => {
  it('rejects missing prerequisites and invalid limits at startup', () => {
    const { backend, storage } = setup()
    expect(() => new Booth({ ...config, storage, backend, ietfPayment: undefined })).toThrow(/ietfPayment/)
    expect(() => new Booth({ ...config, storage, backend: { ...backend, sendPayment: undefined } })).toThrow(/sendPayment/)
    expect(() => new Booth({ ...config, storage, backend, ietfSession: { sessionPruneIntervalMs: 0 } })).toThrow()
  })

  it.each([undefined, 'Payment-Authorization'] as const)('opens, uses, tops up and closes a session (header %s)', async header => {
    const { storage, backend, invoices } = setup()
    const upstream = vi.fn(async () => new Response('result'))
    vi.stubGlobal('fetch', upstream)
    const booth = new Booth({ ...config, storage, backend, ietfPayment: { ...config.ietfPayment, header } })
    const send = (payload?: object, challenge?: object) => {
      const headers = new Headers()
      if (payload) headers.set(header ?? 'Authorization', 'Payment ' + Buffer.from(JSON.stringify({ challenge, payload })).toString('base64url'))
      return booth.middleware(new Request('https://test/read', { headers }))
    }
    async function quote() {
      const res = await send()
      expect((await res.json()).ietf_session.deposit_sats).toBe(50)
      const header = res.headers.get('www-authenticate')!.split('Payment ').find(s => s.includes('intent="session"'))!
      const challenge = Object.fromEntries([...header.matchAll(/(\w+)="([^"]+)"/g)].map(m => [m[1], m[2]]))
      const { deposit } = JSON.parse(Buffer.from(challenge.request, 'base64url').toString())
      return { challenge, preimage: invoices.get(deposit.paymentHash)! }
    }
    try {
      const first = await quote()
      const opened = await send({ action: 'open', preimage: first.preimage }, first.challenge)
      expect(opened.headers.get('x-session-balance')).toBe('40')
      const sessionToken = opened.headers.get('x-session-token')
      const bearer = { action: 'bearer', sessionToken }
      expect((await send(bearer)).headers.get('x-session-balance')).toBe('30')
      const second = await quote()
      const topped = await send({ action: 'topup', preimage: second.preimage, sessionToken }, second.challenge)
      expect(topped.headers.get('x-session-balance')).toBe('70')
      const closed = await send({ action: 'close', sessionToken }, second.challenge)
      expect(closed.status).toBe(200)
      expect(closed.headers.get('x-session-closed')).toBe('true')
      expect(closed.headers.get('x-refund-status')).toBe('not-requested')
      expect((await send(bearer)).status).toBe(402)
      expect(upstream).toHaveBeenCalledTimes(3)
      expect(booth.stats.snapshot().revenue.totalCredited).toBe(100)
    } finally { booth.close(); vi.unstubAllGlobals() }
  })
})

it('sweeps idle sessions and releases both timers on close', async () => {
  vi.useFakeTimers()
  const { backend, storage } = setup()
  const booth = new Booth({ ...config, storage, backend, ietfSession: { sessionPruneIntervalMs: 1000 } })
  try {
    const hash = randomBytes(32).toString('hex')
    storage.createSessionWithSettlement({
      sessionId: hash, paymentHash: hash, balanceSats: 0, depositSats: 10,
      bearerToken: 'test', expiresAt: new Date(Date.now() + 500).toISOString(),
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.getSession(hash)?.closedAt).toBeTruthy()
    booth.close()
    expect(vi.getTimerCount()).toBe(0)
  } finally { booth.close(); vi.useRealTimers() }
})

import { expect, test } from 'bun:test'
import { startServer } from './server'

test('one simulated payment buys one greeting', async () => {
  const demo = startServer()
  try {
    const url = new URL('/hello', demo.url)
    const challenge = await fetch(url)
    expect(challenge.status).toBe(402)
    const { l402 } = await challenge.json()
    const status = new URL(l402.payment_url, url)
    expect((await (await fetch(status)).json()).paid).toBe(false)

    const preimage = demo.settle(l402.payment_hash)
    expect((await (await fetch(status)).json()).paid).toBe(true)
    const headers = { Authorization: `L402 ${l402.macaroon}:${preimage}` }
    const response = await fetch(url, { headers })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ greeting: 'Hello from Bun!' })
    expect((await fetch(url, { headers })).status).toBe(402)
  } finally {
    await demo.close()
  }
})

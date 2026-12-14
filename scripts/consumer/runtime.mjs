import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

export async function smoke() {
  const backend = paymentSimulator()
  const booth = new Booth({
    adapter: 'web-standard', storage: memoryStorage(), backend,
    rootKey: '1234567890abcdef'.repeat(4), invoiceMaxAgeMs: 0,
    upstream: 'https://fixture.invalid', strictPricing: true,
    lnurlcash: { mints: ['mint.example.com'], onNoteReceived: () => {} },
    discovery: true, receipts: true, resolvePrice: ({ price }) => price,
    pricing: { '/read': { default: 1, premium: 21 } },
  })
  try {
    const url = 'https://test.invalid/read?tier=premium'
    const discovery = await booth.middleware(new Request(new URL('/.well-known/toll-booth', url)))
    const catalogue = await discovery.json()
    if (!catalogue.routes['/read'].premium.methods.includes('lnurlcash')) throw Error('Missing LNURLcash price')
    const lookup = await booth.middleware(new Request(new URL(catalogue.receiptPath, url)))
    if (lookup.status !== 401) throw Error('Missing receipt authorisation')
    const res = await booth.middleware(new Request(url))
    if (res.status !== 402 || !res.headers.get('x-lnurlcash')?.startsWith('lnurlcashreq1')) throw Error('Missing challenge')
    const { l402, lnurlcash } = await res.json()
    if (lnurlcash.amount !== '21' || !l402.macaroon) throw Error('Incorrect quote')
    const preimage = backend.settle(l402.payment_hash)
    const poll = await booth.invoiceStatusHandler(new Request(new URL(l402.payment_url, url)))
    const status = await poll.json()
    if (!status.paid || status.preimage !== preimage) throw Error('Missing settlement')
  } finally { booth.close() }
}
export default { test: smoke }

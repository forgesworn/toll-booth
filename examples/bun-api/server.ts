import { randomBytes } from 'node:crypto'
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

export function startServer(port = 0) {
  const hostname = '127.0.0.1'
  const upstream = Bun.serve({
    hostname, port: 0,
    fetch: () => Response.json({ greeting: 'Hello from Bun!' }),
  })

  const backend = paymentSimulator()
  const booth = new Booth({
    adapter: 'web-standard',
    storage: memoryStorage(),
    rootKey: randomBytes(32).toString('hex'),
    backend,
    upstream: upstream.url.origin,
    pricing: { '/hello': 1 },
    defaultInvoiceAmount: 1,
    strictPricing: true,
  })

  const server = Bun.serve({
    hostname, port,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === 'GET' && path === '/hello') return booth.middleware(request)
      if (request.method === 'GET' && path.startsWith('/invoice-status/')) {
        return booth.invoiceStatusHandler(request)
      }
      return new Response(null, { status: 404 })
    },
  })

  return {
    url: server.url,
    // Only the in-process test can simulate payment.
    settle: backend.settle,
    async close() {
      await server.stop(true)
      await upstream.stop(true)
      booth.close()
    },
  }
}

if (import.meta.main) {
  const demo = startServer(3000)
  console.log(`Local simulator. Try curl -i ${demo.url}hello`)
  process.once('SIGINT', () => demo.close())
  process.once('SIGTERM', () => demo.close())
}

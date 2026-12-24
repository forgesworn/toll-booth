# Deployment Guide

For the default SQLite store on Node.js, use 22.14 or later in the 22.x
series, or 23.6 or later. The driver requires Node-API 10. This guide also
covers Bun, Deno and edge-runtime adapters.

## Deployment architecture

```mermaid
graph TB
    subgraph "Option A: Sidecar"
        A_LB[Load balancer / reverse proxy]
        A_TB[toll-booth<br/>Express or Hono]
        A_API[Your API<br/>any language]
        A_LB --> A_TB --> A_API
    end

    subgraph "Option B: Embedded"
        B_LB[Load balancer / reverse proxy]
        B_APP[Your Express/Hono app<br/>with toll-booth middleware]
        B_LB --> B_APP
    end

    subgraph "Option C: Edge / Serverless"
        C_CDN[CDN / Edge network]
        C_TB[toll-booth<br/>Web Standard adapter]
        C_API[Upstream API]
        C_CDN --> C_TB --> C_API
    end
```

**Sidecar** - toll-booth runs as a separate process in front of your API. Best when the upstream is written in another language (Go, Python, C++, etc.). See [valhalla-proxy](../examples/valhalla-proxy/) for a complete example.

**Embedded** - toll-booth middleware is wired directly into your Express or Hono application. Best when you're already running a Node.js/Bun server. Fewer moving parts.

**Edge / Serverless** - toll-booth runs on Cloudflare Workers, Deno Deploy, or similar platforms using the Web Standard adapter. Requires Cashu-only mode (no persistent Lightning node) or an external Lightning backend accessible via HTTP.

---

## Docker Compose

The most common production deployment. See [`examples/valhalla-proxy/`](../examples/valhalla-proxy/) for the complete reference.

```yaml
services:
  toll-booth:
    build: .
    restart: always
    ports:
      - "0.0.0.0:3000:3000"
    environment:
      - PHOENIXD_URL=http://phoenixd:9740
      - PHOENIXD_PASSWORD=${PHOENIXD_PASSWORD}
      - ROOT_KEY=${ROOT_KEY}
      - TOLL_BOOTH_DB_PATH=/data/toll-booth.db
      - TRUST_PROXY=true
    volumes:
      - toll-booth-data:/data
    depends_on:
      - phoenixd

  phoenixd:
    image: ghcr.io/acinq/phoenixd:latest
    restart: always
    volumes:
      - phoenixd-data:/root/.phoenix
    command: ["--agree-to-terms-of-service", "--http-bind-ip", "0.0.0.0"]

volumes:
  toll-booth-data:
  phoenixd-data:
```

**Key points:**
- Mount a Docker volume for `TOLL_BOOTH_DB_PATH` so the SQLite database survives container restarts
- Keep Phoenixd's port on `127.0.0.1` (or internal Docker network only); it should not be publicly accessible
- Set `TRUST_PROXY=true` if running behind a load balancer or reverse proxy

### Dockerfile

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY dist/ ./dist/
EXPOSE 3000
CMD ["node", "dist/server.js"]
```

---

## Reverse proxy (nginx / Caddy)

When running toll-booth behind a reverse proxy, configure it to forward client IPs and set `trustProxy: true` in toll-booth.

### nginx

```nginx
server {
    listen 443 ssl http2;
    server_name api.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Rate-limit invoice creation
    location = /create-invoice {
        limit_req zone=invoices burst=5 nodelay;
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

### Caddy

```
api.example.com {
    reverse_proxy localhost:3000
}
```

Caddy automatically provisions TLS and sets `X-Forwarded-For`.

---

## Cloudflare Workers (Cashu-only)

Serverless deployment using the Web Standard adapter. No Lightning node required; payments are accepted via Cashu ecash tokens.

```typescript
import { Booth } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard',
  redeemCashu: async (token, paymentHash) => {
    // Call your Cashu mint's API to verify and redeem the token
    const res = await fetch('https://mint.example.com/v1/melt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    const data = await res.json()
    return data.amount
  },
  pricing: { '/api/resource': 5 },
  upstream: 'https://your-api.example.com',
  storage: memoryStorage(), // per isolate and lost on restart; see the limitations below
})

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/cashu-redeem' && request.method === 'POST')
      return booth.cashuRedeemHandler(request)
    if (url.pathname.startsWith('/invoice-status/'))
      return booth.invoiceStatusHandler(request)
    if (url.pathname === '/create-invoice' && request.method === 'POST')
      return booth.createInvoiceHandler(request)
    return booth.middleware(request)
  },
}
```

**Limitations:**
- No SQLite. `memoryStorage()` holds state per isolate and loses it on a cold start, so it is not suitable for Lightning payments in production (see [Horizontal scaling](#horizontal-scaling)). xcashu and LNURLcash payments are spent at the mint, so a token cannot be used twice. A custom `StorageBackend` must be synchronous, which rules out KV and calls to a Durable Object
- No persistent Lightning backend; Cashu-only or an external backend accessible via HTTP
- Worker memory limits apply; monitor credit map size

---

## Deno Deploy

```typescript
import { Booth } from '@forgesworn/toll-booth'
import { lndBackend } from '@forgesworn/toll-booth/backends/lnd'

const booth = new Booth({
  adapter: 'web-standard',
  backend: lndBackend({
    url: Deno.env.get('LND_REST_URL')!,
    macaroon: Deno.env.get('LND_MACAROON')!,
  }),
  pricing: { '/api/resource': 10 },
  upstream: Deno.env.get('UPSTREAM_URL')!,
})

Deno.serve({ port: 3000 }, async (req: Request) => {
  const url = new URL(req.url)
  if (url.pathname.startsWith('/invoice-status/'))
    return booth.invoiceStatusHandler(req)
  if (url.pathname === '/create-invoice' && req.method === 'POST')
    return booth.createInvoiceHandler(req)
  return booth.middleware(req)
})
```

Deno Deploy can reach an external LND node over HTTPS. Storage needs the same care as on Workers: `memoryStorage()` is per instance and lost on restart, and a custom backend must be synchronous (see [Horizontal scaling](#horizontal-scaling)).

---

## Bun

```typescript
import { Booth } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'
import { sqliteStorage } from '@forgesworn/toll-booth/storage/sqlite'

const booth = new Booth({
  adapter: 'web-standard',
  backend: phoenixdBackend({
    url: process.env.PHOENIXD_URL!,
    password: process.env.PHOENIXD_PASSWORD!,
  }),
  pricing: { '/api/resource': 10 },
  upstream: process.env.UPSTREAM_URL!,
})

Bun.serve({
  port: 3000,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname.startsWith('/invoice-status/'))
      return booth.invoiceStatusHandler(req)
    if (url.pathname === '/create-invoice' && req.method === 'POST')
      return booth.createInvoiceHandler(req)
    return booth.middleware(req)
  },
})
```

Bun supports SQLite natively. toll-booth's `better-sqlite3` dependency works with Bun's Node.js compatibility layer.

---

## Hono (multi-runtime)

Hono runs on Node.js, Deno, Bun, and Cloudflare Workers with the same code:

```typescript
import { Hono } from 'hono'
import { createHonoTollBooth, type TollBoothEnv } from '@forgesworn/toll-booth/hono'
import { createTollBooth } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'
import { sqliteStorage } from '@forgesworn/toll-booth/storage/sqlite'

const storage = sqliteStorage({ path: './toll-booth.db' })
const engine = createTollBooth({
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  storage,
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',
  rootKey: process.env.ROOT_KEY!,
})

const tollBooth = createHonoTollBooth({ engine })
const app = new Hono<TollBoothEnv>()

app.route('/', tollBooth.createPaymentApp({
  storage,
  rootKey: process.env.ROOT_KEY!,
  tiers: [],
  defaultAmount: 1000,
}))

app.use('/api/*', tollBooth.authMiddleware)
app.get('/api/resource', (c) => c.json({ message: 'Paid content' }))

export default app
```

---

## Choosing a Lightning backend

```mermaid
flowchart TD
    A{Need a Lightning node?}
    A -->|No| B[Cashu-only mode]
    A -->|Yes| C{Self-hosted?}
    C -->|Simplest setup| D[Phoenixd]
    C -->|Already running LND| E[LND backend]
    C -->|Already running CLN| F[CLN backend]
    C -->|Want hosted/shared| G[LNbits backend]
    C -->|Already running BTCPay Server| I[BTCPay backend]
    C -->|Any NWC wallet| H[NWC backend]
```

| Backend | Best for |
|---------|----------|
| **Phoenixd** | Simplest self-hosted option; auto-manages channels |
| **LND** | Existing LND infrastructure; industry standard |
| **CLN** | Existing Core Lightning infrastructure |
| **LNbits** | Shared or hosted Lightning; multi-tenant setups |
| **BTCPay Server** (beta) | Existing BTCPay store with a Lightning node; receive-only |
| **NWC** | Any Nostr Wallet Connect wallet; no direct node access needed |
| **Cashu-only** | Serverless; no Lightning infrastructure at all |

---

## Monitoring

Use the event hooks for operational visibility:

```typescript
const booth = new Booth({
  // ...
  onPayment: () => {
    metrics.increment('payments')
  },
  onRequest: (event) => {
    metrics.histogram('request_latency', event.latencyMs)
    metrics.increment('requests', { auth: event.authenticated ? 'l402' : 'free' })
  },
  onChallenge: () => {
    metrics.increment('challenges')
  },
})
```

Events can include request paths, payment identifiers and balances. Avoid using those as metric labels. See [diagnostics and reconciliation](operations.md#diagnostics-and-reconciliation).

---

## Horizontal scaling

Verifying a macaroon needs only the `rootKey`, but accepting a payment does not. Settlement markers, credit balances, sessions and payment challenges live in the `StorageBackend`, and they are what stop one payment being used twice. Every instance that takes payments must therefore use the same storage.

### What is stateless

**Macaroon verification** requires only the `rootKey` (a 32-byte shared secret). Every instance that shares the same `rootKey` can verify any macaroon minted by any other instance.

**Caveat enforcement** (route, expires, ip) is evaluated against the current request context.

**Preimage verification** (SHA256 check) is a pure computation.

### What is stateful

**Settlements and credit balances.** Credit for a paid L402 credential is recorded in storage, so every instance must read the same record.

**Payment challenges and sessions.** IETF Payment charges and session deposits are accepted only by the storage that recorded the challenge. Sessions, their balances and their refunds live in the same storage.

**Invoice records and Cashu claims** serve status polling, Cashu redemption and crash recovery, so those requests must reach the storage that created the invoice.

**Per-instance memory.** The free-tier allowance is held in memory, so each instance keeps its own. Usage stats are too, unless `persistStats` stores them.

### Scaling strategies

**Single instance (recommended):** One toll-booth instance with SQLite. Handles thousands of requests per second. This is sufficient for most deployments.

**Separate storage per instance is not supported.** Do not run several instances that each have their own database, including behind a load balancer with sticky sessions. An instance cannot see payments recorded in another instance's storage, and status, redemption and session requests fail when they reach an instance that did not issue the invoice or challenge. Load balancer affinity does not change this.

**Shared storage:** Several instances can share one `StorageBackend`, provided its settlement, crediting and session operations are atomic across all of them. The interface is synchronous today, which makes a network database such as PostgreSQL or Redis impractical, since their Node drivers are asynchronous. See `src/storage/interface.ts` for the contract each operation must meet.

### Key management for distributed deployments

All instances must share the same `rootKey`. A macaroon minted by instance A must be verifiable by instance B. Store the root key in a secrets manager (AWS Secrets Manager, HashiCorp Vault, Kubernetes Secrets) and inject it via environment variable. Never derive different keys per instance.

If you rotate the root key, all outstanding macaroons become invalid. Coordinate rotation with your credit tier durations, or implement a brief grace period by checking against both the old and new keys (this requires a thin wrapper around the `Booth` class).

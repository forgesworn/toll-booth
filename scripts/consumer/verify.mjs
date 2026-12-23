import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { Server } from 'node:http'
import { once } from 'node:events'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { smoke } from './runtime.mjs'

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit', timeout: 120_000 })
}
await smoke()
const readme = readFileSync('node_modules/@forgesworn/toll-booth/README.md', 'utf8')
const examples = ['## Minimal example', '### Express', '### Web Standard (Deno / Bun / Workers)', '### Hono']
const files = examples.map((heading, i) => {
  const block = readme.split(heading + '\n')[1]?.split('```typescript\n')[1]?.split('```')[0]
  assert(block, 'Missing ' + heading)
  const name = 'example-' + i + '.ts'
  writeFileSync(name, block)
  return name
})
const pricing = readFileSync('pricing-and-receipts.md', 'utf8')
const snippets = [...pricing.matchAll(/```ts\n([\s\S]*?)```/g)].map(match => match[1])
assert.equal(snippets.length, 2)
writeFileSync('pricing.ts', snippets.join('\n') + '\nexport { metering, pricing }')
writeFileSync('deno.d.ts', 'declare const Deno: { serve(opts: {port:number}, handler: (req:Request) => Promise<Response>): void }')
// A backend written without type annotations must still fit the interface
writeFileSync('backend.ts', `import type { LightningBackend } from '@forgesworn/toll-booth'
class Node {
  async createInvoice() { return { bolt11: '', paymentHash: '' } }
  async checkInvoice(hash: string) { return hash ? { paid: false, notFound: true } : { paid: true, preimage: '' } }
}
export const backend: LightningBackend = new Node()
`)
run(process.execPath, [process.argv[2], '--skipLibCheck', '--strict', '--module', 'Node16', '--target', 'ES2022', '--types', 'node', 'deno.d.ts', 'pricing.ts', 'backend.ts', ...files])
const example = await import('./pricing.js')
assert.deepEqual(example.pricing, { '/read': { default: 5, large: 20 } })
assert.equal(example.metering.resolvePrice({ price: { sats: 5 }, headers: new Headers({ 'x-model': 'large' }) }), 20)
assert.equal(example.metering.measureCost({ headers: new Headers({ 'x-usage-tokens': '125' }) }), 2)
console.log('PASS pricing and OpenAPI examples')
process.env.ROOT_KEY = '0123456789abcdef'.repeat(4)
process.env.PHOENIXD_PASSWORD = 'test'
process.env.LND_MACAROON = 'ab'.repeat(32)
const listen = Server.prototype.listen
let server, handler
Server.prototype.listen = function () {
  server = this
  return listen.call(this, 0, '127.0.0.1')
}
globalThis.Deno = { serve(_, fn) { handler = fn } }
for (const [i, name] of files.entries()) {
  const example = await import('./' + name.replace('.ts', '.js'))
  try {
    const req = new Request('http://localhost/api/resource', { method: 'HEAD' })
    let res
    if (server) {
      if (!server.listening) await once(server, 'listening')
      res = await fetch('http://127.0.0.1:' + server.address().port + '/api/resource', { method: 'HEAD' })
    } else if (handler) res = await handler(req)
    else res = await example.default.request(req)
    assert.equal(res.status, 402)
    assert.equal(res.headers.get('x-l402-price-sats'), i === 2 ? '5' : '10')
    console.log('PASS', examples[i])
  } finally {
    server?.close()
    server = handler = undefined
  }
}
Server.prototype.listen = listen
writeFileSync('run.mjs', "import { smoke } from './runtime.mjs'; await smoke()")
run('deno', ['run', '--allow-read', '--allow-env', '--node-modules-dir=manual', 'run.mjs'])
run('bun', ['run', 'run.mjs'])
run(resolve('node_modules/.bin/esbuild'), ['runtime.mjs', '--bundle', '--platform=node', '--format=esm',
  '--banner:js=import {createRequire} from "node:module";const require=createRequire("/worker.mjs");', '--outfile=worker.mjs'])
run(resolve('node_modules/.bin/workerd'), ['test', '-s', 'http=127.0.0.1:0', 'wrangler.json'])

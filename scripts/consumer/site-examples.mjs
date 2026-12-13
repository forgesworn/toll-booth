import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { Server } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { format } from 'node:util'
import { pricingFromOpenApi } from '@forgesworn/toll-booth'

const expected = {
  quickstart: '402 10',
  'agent-integration': "10\n[ 'mint.example.org' ]",
  lnurlcash: "402 10 [ 'mint.example.org' ]\ntrue",
  lightning: 'true true', xcashu: '402 true', x402: '402 true', 'ietf-payment': '402 true'
}
const files = []
const config = readFileSync('site/docs/configuration.md', 'utf8')
const imports = config.match(/^```typescript\n([\s\S]*?)^```/m)[1]
writeFileSync('imports.mjs', imports)
await import('./imports.mjs')
for (const name of ['llms.txt', 'llms-small.txt', 'llms-full.txt']) {
  assert.equal(readFileSync('node_modules/@forgesworn/toll-booth/' + name, 'utf8'), readFileSync('site/' + name, 'utf8'))
}
const listen = Server.prototype.listen
const log = console.log
let server
Server.prototype.listen = function () {
  server = this
  return listen.call(this, 0, '127.0.0.1')
}
for (const path of readdirSync('site', { recursive: true }).filter(p => p.endsWith('.md'))) {
  const doc = readFileSync('site/' + path, 'utf8')
  const name = path.split('/').pop().slice(0, -3)
  for (const [,source] of doc.matchAll(/^```js\n([\s\S]*?)^```/gm)) {
    const file = 'guide-' + files.length + '.mjs'
    files.push(file)
    writeFileSync(file, source)
    const lines = []
    console.log = (...args) => lines.push(format(...args))
    try {
      const { default: app } = await import('./' + file)
      if (server || app) {
        let response
        if (server) {
          if (!server.listening) await once(server, 'listening')
          response = await fetch('http://127.0.0.1:' + server.address().port + '/forecast')
        } else {
          response = await app.fetch(new Request('https://example.org/forecast'))
        }
        assert.equal(response.status, 402)
        if (name === 'workers') assert.ok(response.headers.get('X-LNURLcash'))
        else assert.ok((await response.json()).l402)
      } else {
        assert.equal(lines.join('\n'), expected[name], path)
        delete expected[name]
      }
      log('PASS', path)
    } finally {
      console.log = log
      server?.close()
      server = undefined
    }
  }
}
Server.prototype.listen = listen
assert.deepEqual(expected, {})
assert.ok(files.length >= 10)
assert.deepEqual(pricingFromOpenApi(JSON.parse(readFileSync('site/openapi.json'))), { '/forecast': 10 })
execFileSync(process.execPath, [process.argv[2], '--noEmit', '--allowJs', '--checkJs', '--skipLibCheck',
  '--module', 'Node16', '--target', 'ES2022', '--types', 'node', ...files], { stdio: 'inherit' })

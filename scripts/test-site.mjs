import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { once } from 'node:events'

const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }
const path = new URL(JSON.parse(readFileSync('site/version.json')).homepage).pathname
const local = createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname
  const file = resolve('site', name.slice(path.length) || 'index.html')
  try {
    if (!name.startsWith(path) || !file.startsWith(resolve('site') + sep)) throw Error()
    const body = readFileSync(file)
    res.writeHead(200, { 'Content-Type': (types[extname(file)] || 'text/plain') + '; charset=utf-8' })
    res.end(body)
  } catch { res.writeHead(404).end() }
})
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
try {
  let base = process.env.LIVE_URL
  if (!base) {
    local.listen(0, '127.0.0.1')
    await once(local, 'listening')
    base = 'http://127.0.0.1:' + local.address().port + path
  }
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 960 }, permissions: ['clipboard-read', 'clipboard-write'] })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('response', r => { if (r.status() >= 400) errors.push(r.url()) })
    page.on('request', r => { if (!r.url().startsWith(base)) errors.push(r.url()) })
    await page.goto(base)
    if (process.env.CAPTURE_DIR) await page.screenshot({ path: process.env.CAPTURE_DIR + '/home-' + width + '.png' })
    const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), page.url() + ' overflow')
    await fits()
    await page.locator('.copy').click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'npm install @forgesworn/toll-booth')
    await page.getByText('Try the demo ↓').click()
    for (const method of ['Lightning','LNURLcash','Cashu','xcashu','x402','IETF Payment']) {
      await page.selectOption('#method', method)
      for (const state of ['402','Proof ready','200 OK']) {
        await page.locator('#advance').click()
        assert.equal(await page.textContent('#state'), state)
      }
      assert.match(await page.textContent('#trace'), /HTTP 200 OK/)
      if (method === 'LNURLcash') assert.match(await page.textContent('#trace'), /X-LNURLcash: <bearer note>/)
      assert.equal(await page.textContent('#sign'), '200')
      await fits()
      await page.locator('#reset').click()
      assert.equal(await page.textContent('#sign'), '402')
    }
    await page.fill('#calls', '40')
    await page.fill('#price', '7')
    assert.equal(await page.textContent('#gross'), '8,400 sats')
    await page.selectOption('#unit', 'usd')
    assert.equal(await page.textContent('#gross'), '$84.00')
    await page.fill('#calls', '-1')
    assert.equal(await page.textContent('#gross'), 'Check the amounts')
    await page.locator('nav').getByText('Docs').click()
    await page.locator('.library').waitFor()
    await fits()
    const pages = await page.locator('.rows a').evaluateAll(nodes => nodes.map(a => a.href))
    assert.equal(pages.length, 18)
    for (const link of pages) {
      assert.equal((await page.goto(link)).status(), 200, link)
      assert(await page.locator('article h1').isVisible(), link)
      await fits()
      if (link.endsWith('lnurlcash.html')) {
        await page.locator('article .copy').click()
        assert.match(await page.evaluate(() => navigator.clipboard.readText()), /lnurlcash: \{ mints:/)
        if (process.env.CAPTURE_DIR) await page.screenshot({ path: process.env.CAPTURE_DIR + '/notes-' + width + '.png' })
      }
    }
    assert.deepEqual(errors, [])
    console.log('PASS', base, width, 'px, 6 payment simulations, calculator, clipboard and', pages.length, 'articles')
    await page.close()
  }
} finally {
  if (local.listening) local.close()
  await browser.close()
}

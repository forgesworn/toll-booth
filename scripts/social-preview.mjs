import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'

// Render the same original artwork at social card dimensions without a server.
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
  const read = name => readFileSync('website/' + name, 'utf8')
  await page.setContent(`<style>${read('site.css')}
    body {padding:58px 60px 0} .hero {padding:36px 0;gap:4%;grid-template-columns:1fr 1fr}
    .hero h1 {font-size:91px;margin:10px 0 36px}
    .brand {font-size:36px} .brand svg {width:44px}
    .pitch p {font-size:25px;line-height:1.45;margin:0}
    .eyebrow {font-size:17px}
    </style>
    <div class="brand">${read('mark.svg')} toll-booth</div>
    <div class="hero"><div class="pitch">
      <h1>Make any<br>API <em>payable.</em></h1>
      <p>HTTP 402 middleware for developers and AI agents. Lightning, Cashu, LNURLcash and x402.</p>
    </div><div class="scene">${read('booth.svg')}</div></div>
    <div class="eyebrow">ForgeSworn / Open source / TypeScript</div>`)
  await page.screenshot({ path: 'social-preview.png' })
} finally { await browser.close() }

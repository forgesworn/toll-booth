import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import { marked } from 'marked'

const read = path => readFileSync(path, 'utf8')
const pkg = JSON.parse(read('package.json'))
const base = new URL(process.env.SITE_URL || pkg.homepage)
assert(base.protocol === 'https:' && base.pathname.endsWith('/') && !base.search && !base.hash)
const url = path => new URL(path, base).href
const repo = 'https://github.com/forgesworn/toll-booth'
const npm = 'https://www.npmjs.com/package/' + pkg.name
const out = 'site/'
const check = process.argv.includes('--check')
const write = (path, content) => {
  mkdirSync(dirname(out + path), { recursive: true })
  writeFileSync(out + path, content)
}
const esc = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const groups = {
  docs: ['quickstart', 'agent-integration', 'configuration', 'api-reference', 'pricing-and-receipts', 'troubleshooting'],
  payments: ['lightning', 'cashu', 'xcashu', 'lnurlcash', 'x402', 'ietf-payment'],
  guides: ['payment-methods', 'inference', 'workers', 'no-accounts', 'aperture'],
  examples: ['frameworks']
}
const methods = [
  ['L402', 'Unlock a route using a Lightning invoice and a macaroon.'],
  ['Cashu', 'Redeem ecash for credits to use across calls.'],
  ['xcashu', 'Present Cashu proofs in a single request header.'],
  ['LNURLcash', 'Accept a bearer note with one rotation at the mint.'],
  ['x402', 'Quote in US cents and verify stablecoin settlement.'],
  ['IETF Payment', 'Accept MPP Lightning charges with a separate payment header.']
]
const pages = Object.entries(groups).flatMap(([group, slugs]) => slugs.map((slug, i) => {
  const path = group + '/' + slug
  const source = ['configuration','pricing-and-receipts'].includes(slug) ? path : 'docs/site/' + path
  const md = read(source + '.md').trim()
  const title = md.split('\n')[0].replace(/^# /, '')
  const label = group === 'payments' ? methods[i][0] : title
  const description = md.split('\n\n').find((s, i) => i > 0 && !s.startsWith('#'))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replaceAll('`', '').slice(0, 190)
  return { path, group, title, label, md, description }
}))

rmSync(out, { recursive: true, force: true })
mkdirSync(out)
for (const asset of ['site.css','site.js','mark.svg','openapi.json']) cpSync('website/' + asset, out + asset)
cpSync('social-preview.png', out + 'social-preview.png')
const entries = pages.map(p => '- [' + p.title + '](' + url(p.path + '.md') + ')').join('\n')
const brief = '# toll-booth\n\n> ' + pkg.description + '\n\n' +
  'Install `npm install @forgesworn/toll-booth` (ESM). Default SQLite storage needs Node.js 22.14 or later in the 22.x series, or 23.6 or later. Try `npx @forgesworn/toll-booth demo` on Node.js 22.13+ with simulated payments and in-memory storage.\n\n' +
  JSON.parse(read('context7.json')).rules.map(rule => '- ' + rule).join('\n') +
  '\n\n[Current release](' + npm + ') · [Documentation](' + url('docs.html') + ') · [Source](' + repo + ')\n'
const index = brief + '\n## Guides and reference\n\n' + entries +
  '\n\n## Optional\n\n- [Complete guide](' + url('llms-full.txt') + ')\n- [Illustrative OpenAPI contract](' + url('openapi.json') +
  ')\n- [ForgeSworn library guide](https://forgesworn.dev/llms.txt)\n- [Rust implementation](https://github.com/forgesworn/toll-booth-rs)\n'
const full = brief + '\n' + pages.map(p =>
  p.md.replace(/\]\(([^)]+)\)/g, (_, href) => '](' + new URL(href, url(p.path + '.md')).href + ')')
).join('\n\n---\n\n') + '\n'
for (const [file, content] of Object.entries({ 'llms.txt': index, 'llms-small.txt': brief, 'llms-full.txt': full })) {
  if (!process.env.SITE_URL) {
    if (check) assert(read(file) === content, file + ' is stale. Run npm run build:docs')
    else writeFileSync(file, content)
  }
  write(file, content)
}

function nav(current = '') {
  return Object.keys(groups).map(group => {
    const list = pages.filter(p => p.group === group).map(p =>
      '<a ' + (current === p.path ? 'aria-current="page" ' : '') + 'href="' + (current ? '../' : '') + p.path + '.html">' + esc(p.label) + '</a>'
    ).join('')
    return current ? '<p class="eyebrow">' + group + '</p>' + list :
      '<h2>' + (group === 'docs' ? 'Getting started' : group[0].toUpperCase() + group.slice(1)) + '</h2><div class="rows">' + list + '</div>'
  }).join('')
}

// These are public verification values from the respective HTML tags.
const ownership = [
  ['google-site-verification', process.env.GOOGLE_SITE_VERIFICATION],
  ['msvalidate.01', process.env.BING_SITE_VERIFICATION]
].filter(([, value]) => value).map(([name, value]) => {
  assert(/^[A-Za-z0-9_=-]{8,256}$/.test(value), 'Expected only the public content value for ' + name)
  return '<meta name="' + name + '" content="' + value + '">'
}).join('\n')

const documents = []
function layout(path, title, description, content, markdown) {
  const root = path.includes('/') ? '../' : './'
  const canonical = url(path)
  documents.push(canonical)
  const software = {
    '@context': 'https://schema.org', '@type': 'SoftwareSourceCode',
    name: 'toll-booth', description: pkg.description, url: base.href, codeRepository: repo,
    programmingLanguage: 'TypeScript', license: repo + '/blob/main/LICENSE',
    runtimePlatform: ['Node.js','Deno','Bun','Cloudflare Workers'], author: { '@type': 'Organization', name: 'ForgeSworn', url: 'https://forgesworn.dev/' }
  }
  const data = path ? {
    '@context': 'https://schema.org', '@type': 'TechArticle', headline: title, url: canonical, description,
    about: { '@type': 'SoftwareSourceCode', name: 'toll-booth', url: base.href }
  } : software
  write(path || 'index.html', `<!doctype html>
<html lang="en-GB"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · toll-booth</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="${root}mark.svg">
<link rel="stylesheet" href="${root}site.css">
<link rel="sitemap" type="application/xml" href="${root}sitemap.xml">
<link rel="describedby" href="${root}llms.txt">
<link rel="alternate" type="text/markdown" href="${root}${markdown}">
<meta property="og:title" content="${esc(title)} · toll-booth">
<meta property="og:type" content="website"><meta property="og:url" content="${canonical}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${url('social-preview.png')}">
<meta name="twitter:card" content="summary_large_image">
${path ? '' : ownership}
<script type="application/ld+json">${JSON.stringify(data)}</script>
<script defer src="${root}site.js"></script>
</head><body>
<a class="skip" href="#main">Skip to content</a>
<header><a class="brand" href="${root}"><img src="${root}mark.svg" alt="">toll-booth</a>
<nav aria-label="Primary"><a href="${root}#methods">Payments</a><a href="${root}docs.html">Docs</a><a href="${root}docs/agent-integration.html">AI agents</a><a href="${repo}">GitHub ↗</a></nav></header>
<main id="main">${content}</main>
<footer><span>Built by <a href="https://forgesworn.dev/">ForgeSworn</a></span>
<div><a href="${npm}">npm v${pkg.version}</a><a href="${root}llms.txt">llms.txt</a><a href="${root}openapi.json">OpenAPI</a><a href="${repo}/blob/main/SECURITY.md">Security</a><a href="${repo}/blob/main/LICENSE">MIT</a></div></footer>
</body></html>\n`)
}

const home = read('website/home.html').replace('{{version}}', pkg.version).replace('{{scene}}', read('website/booth.svg'))
  .replace('{{methods}}', methods.map(([name, detail], i) =>
    '<a href="payments/' + groups.payments[i] + '.html"><strong>' + name + ' ↗</strong><span>' + detail + '</span></a>'
  ).join(''))
write('index.md', brief + '\n' + entries + '\n')
write('docs.md', '# Documentation\n\n' + entries + '\n')
layout('', 'HTTP 402 payments for APIs and AI agents', pkg.description, home, 'index.md')
layout('docs.html', 'Documentation', 'Quick starts, payment methods, examples and the API reference for toll-booth.',
  '<section class="library"><p class="eyebrow">toll-booth / v' + pkg.version + '</p><h1>Documentation</h1>' +
  '<p>Choose a guide or download the <a href="llms-full.txt">complete plain-text reference</a>.</p>' + nav() + '</section>', 'docs.md')
for (const p of pages) {
  const body = marked.parse(p.md).replace(/href="([^":]+)\.md"/g, 'href="$1.html"')
  write(p.path + '.md', p.md + '\n')
  layout(p.path + '.html', p.title, p.description,
    '<div class="reader"><aside aria-label="Documentation">' + nav(p.path) +
    '</aside><article><a href="../docs.html">← All docs</a> · <a href="../' + p.path + '.md">Markdown</a>' +
    body + '</article></div>', p.path + '.md')
}
write('sitemap.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  documents.map(loc => '  <url><loc>' + loc + '</loc></url>').join('\n') + '\n</urlset>\n')
write('robots.txt', 'User-agent: *\nAllow: /\n\nSitemap: ' + url('sitemap.xml') + '\n')
write('version.json', JSON.stringify({ name: pkg.name, version: pkg.version, homepage: base.href }) + '\n')

// Check the full site at the deployed path, including nested Markdown and navigation links.
const files = readdirSync(out, { recursive: true })
for (const path of files.filter(p => /\.(html|md|txt)$/.test(p))) {
  const source = read(out + path)
  const html = path.endsWith('.html')
  if (html) {
    assert.equal(source.match(/<h1>/g)?.length, 1, path)
    JSON.parse(source.match(/application\/ld\+json">(.+?)<\/script>/)[1])
  }
  for (const [, link] of source.matchAll(html ? /(?:href|src)="([^"]+)"/g : /\]\(([^)]+)\)/g)) {
    const target = new URL(link, url(path))
    if (target.origin !== base.origin) continue
    assert(target.pathname.startsWith(base.pathname), path + ' escapes site ' + link)
    const dest = posix.normalize(target.pathname.slice(base.pathname.length) || 'index.html')
    assert(files.includes(dest), path + ' has broken link ' + link)
    if (target.hash) assert(read(out + dest).includes('id="' + target.hash.slice(1) + '"'), link)
  }
}
console.log('Checked', documents.length, 'HTML pages and Markdown, sitemap and discovery files at', base.href)

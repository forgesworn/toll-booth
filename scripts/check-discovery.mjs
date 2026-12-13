import { readFileSync, readdirSync } from 'node:fs'
import { relative, join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const pkg = JSON.parse(readFileSync('package.json'))
const base = process.env.SITE_URL || pkg.homepage
const project = 'forgesworn/toll-booth'
const api = 'https://context7.com/api/v2/'
async function request(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) })
  if (!response.ok) throw Error(response.status + ' ' + new URL(url).pathname)
  return response
}
const summary = { at: new Date().toISOString(), url: base }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const checks = {
  async site() {
    const files = readdirSync('site', { recursive: true, withFileTypes: true })
      .filter(e => e.isFile()).map(e => relative('site', join(e.parentPath, e.name)))
    for (let i = 0; i < files.length; i += 5) {
      await Promise.all(files.slice(i, i + 5).map(async path => {
        const res = await request(base + (path === 'index.html' ? '' : path))
        assert.equal(hash(await res.bytes()), hash(readFileSync('site/' + path)), path + ' differs')
        assert.doesNotMatch(res.headers.get('x-robots-tag') || '', /noindex/i)
      }))
    }
    return { matchedFiles: files.length }
  },
  async npm() {
    const info = await (await request('https://registry.npmjs.org/@forgesworn%2ftoll-booth/latest')).json()
    assert.equal(info.homepage, base)
    assert.equal(info.version, pkg.version)
    assert(info.keywords.includes('lnurlcash'))
    return info.version
  },
  async downloads() {
    return (await request('https://api.npmjs.org/downloads/point/last-month/@forgesworn/toll-booth')).json()
  },
  async github() {
    const headers = process.env.GH_TOKEN ? { Authorization: 'Bearer ' + process.env.GH_TOKEN } : {}
    const info = await (await request('https://api.github.com/repos/' + project, headers)).json()
    assert.equal(info.homepage, base)
    assert(info.topics.includes('lnurlcash'))
    return { stars: info.stargazers_count, forks: info.forks_count }
  },
  async context7() {
    const query = new URLSearchParams({ libraryName: 'toll-booth', query: 'LNURLcash' })
    const info = (await (await request(api + 'libs/search?' + query)).json()).results.find(r => r.id === '/' + project)
    assert(info, 'Missing Context7 entry')
    return { updated: info.lastUpdateDate, snippets: info.totalSnippets }
  }
}
for (const [name, query, pattern] of [
  ['notes', 'How do I accept LNURLcash bearer notes with X-LNURLcash and configure mint hosts?', /lnurlcash\s*:\s*\{[\s\S]*?mints/i],
  ['prices', 'Enable price discovery with discovery true GET /.well-known/toll-booth and receipts X-Receipt-Token', /\.well-known\/toll-booth/],
  ['express', 'Set up Express with new Booth and app.use', /new Booth\(/]
]) {
  checks[name] = async () => {
    const data = new URLSearchParams({ libraryId: '/' + project, query, type: 'txt' })
    const text = await (await request(api + 'context?' + data)).text()
    const stale = /\bStripe\b|app\.use\(tollBooth\(config\)\)/i.test(text.split('###')[0])
    if (!pattern.test(text.slice(text.indexOf('###')))) throw Error('Expected example absent')
    if (stale) throw Error('Snippet matched but Context7 maintainer rules still contain incorrect advice')
    return 'matched'
  }
}
for (const [name, check] of Object.entries(checks)) {
  try { summary[name] = await check() }
  catch (error) { summary[name] = { error: error.message }; process.exitCode = 1 }
}
console.log(JSON.stringify(summary, null, 2))

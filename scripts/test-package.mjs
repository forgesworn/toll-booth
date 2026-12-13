import { cpSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'toll-booth-package-'))
try {
  const file = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir], { encoding: 'utf8' }).trim()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  for (const file of ['site-examples.mjs', 'verify.mjs', 'runtime.mjs', 'worker.json']) {
    copyFileSync('scripts/consumer/' + file, join(dir, file === 'worker.json' ? 'wrangler.json' : file))
  }
  execFileSync(process.execPath, ['scripts/build-docs.mjs', '--check'], { stdio: 'inherit' })
  cpSync('site', join(dir, 'site'), { recursive: true })
  copyFileSync('docs/pricing-and-receipts.md', join(dir, 'pricing-and-receipts.md'))
  const opts = { cwd: dir, stdio: 'inherit' }
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', './' + file,
    'express@5', 'hono@4', '@types/express@5', '@types/node@24', 'esbuild@0.28.1', 'workerd@1.20261210.1'], opts)
  execFileSync(process.execPath, ['site-examples.mjs', resolve('node_modules/typescript/bin/tsc')], opts)
  execFileSync(process.execPath, ['verify.mjs', resolve('node_modules/typescript/bin/tsc')], opts)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

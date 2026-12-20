import { cpSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'toll-booth-package-'))
try {
  const file = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir], { encoding: 'utf8' }).trim()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  for (const file of ['interop.mjs', 'site-examples.mjs', 'verify.mjs', 'runtime.mjs', 'worker.json']) {
    copyFileSync('scripts/consumer/' + file, join(dir, file === 'worker.json' ? 'wrangler.json' : file))
  }
  execFileSync(process.execPath, ['scripts/build-docs.mjs', '--check'], { stdio: 'inherit' })
  cpSync('site', join(dir, 'site'), { recursive: true })
  copyFileSync('docs/pricing-and-receipts.md', join(dir, 'pricing-and-receipts.md'))
  const opts = { cwd: dir, stdio: 'inherit' }
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', './' + file,
    'express@5', 'hono@4', '@types/express@5', '@types/node@24', 'esbuild@0.28.1', 'workerd@1.20261210.1'], opts)
  execFileSync(process.execPath, ['site-examples.mjs', resolve('node_modules/typescript/bin/tsc')], opts)
  for (const file of ['server.ts', 'server.test.ts']) copyFileSync('examples/bun-api/' + file, join(dir, file))
  execFileSync('bun', ['test', 'server.test.ts'], opts)
  execFileSync(process.execPath, ['verify.mjs', resolve('node_modules/typescript/bin/tsc')], opts)
  const logging = mkdtempSync(join(dir, 'logging-'))
  for (const file of ['server.mjs', 'logging.test.mjs']) copyFileSync('examples/structured-logging/' + file, join(logging, file))
  execFileSync(process.execPath, ['--test', 'logging.test.mjs'], { ...opts, cwd: logging })
  // Install independent clients after checking the package on its own.
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
    '@apidevtools/swagger-parser@13.1.0', 'ajv@8.20.0',
    '402-mcp@4.6.0', 'mppx@0.22.14', '@x402/core@2.34.0', '@x402/evm@2.34.0',
    '@x402/extensions@2.34.0', 'viem@2.58.13'], opts)
  execFileSync(process.execPath, ['interop.mjs'], opts)
  copyFileSync('docs/openapi.yaml', join(dir, 'openapi.yaml'))
  copyFileSync('scripts/consumer/openapi.mjs', join(dir, 'openapi.mjs'))
  execFileSync(process.execPath, ['openapi.mjs'], opts)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

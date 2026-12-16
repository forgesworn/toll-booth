import Database from 'better-sqlite3'

// better-sqlite3 13 loads its Node-API 10 binding in the constructor.
// Older Node runtimes can terminate before JavaScript can catch an error.
export function openSqlite(path: string, options?: Database.Options): Database.Database {
  const versions = typeof process === 'undefined' ? undefined : process.versions
  if (versions?.node && !versions.bun && !versions.deno && !(Number(versions.napi) >= 10)) {
    throw new Error('SQLite requires Node-API 10. Use Node.js 22.14 or later in the 22.x series, or 23.6 or later.')
  }
  return new Database(path, options)
}

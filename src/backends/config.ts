/**
 * Validate before appending API paths. Never include operator input in errors.
 *
 * Requests to this URL must set `redirect: 'manual'`, because fetch forwards
 * custom credential headers when it follows a redirect to another host.
 */
export function backendUrl(backend: string, url: string): string {
  // URL alone accepts missing slashes and silently normalises some invalid input.
  if (typeof url === 'string' && /^https?:\/\/[^/]/i.test(url) &&
      !/[\s\\?#]/.test(url) && URL.canParse(url)) {
    const parsed = new URL(url)
    if (parsed.hostname && !parsed.username && !parsed.password) return url.replace(/\/$/, '')
  }
  throw new Error(`${backend}: url must be an HTTP(S) base URL without credentials, query or fragment`)
}

export function requireCredential(backend: string, field: string, value: string): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${backend}: ${field} is required`)
  }
}

/** fetch quotes a header value it rejects, so refuse an unsafe credential first. */
export function headerCredential(backend: string, field: string, value: string): string {
  requireCredential(backend, field, value)
  const trimmed = value.trim()
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new Error(`${backend}: ${field} must be printable ASCII without spaces`)
  }
  return trimmed
}

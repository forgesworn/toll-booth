import { report } from './diagnostics.js'

/** An observer cannot veto a completed payment. Never log the supplied error or payload. */
export function observe<T>(handler: ((event: T) => unknown) | undefined, event: T): void {
  if (!handler) return
  const failed = () => report('observer')
  try {
    const result = handler(event)
    if (result != null) void Promise.resolve(result).catch(failed)
  } catch { failed() }
}

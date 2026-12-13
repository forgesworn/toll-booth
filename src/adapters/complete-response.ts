import { upstreamCost, type TollBoothEngine } from '../core/toll-booth.js'
import type { TollBoothResult } from '../core/types.js'

/** Keep streaming responses intact. Only Express has already buffered the body. */
export function completeResponse(engine: TollBoothEngine, result: TollBoothResult,
  response: Pick<Response, 'headers' | 'status'>, start: number, bytes?: number): void {
  if (result.action !== 'proxy' || !result.paymentHash) return
  const { headers, status } = response
  const length = headers.get('content-length')
  if (bytes === undefined && length && /^\d+$/.test(length) && Number.isSafeInteger(Number(length))) {
    bytes = Number(length)
  }
  if (engine.complete) {
    engine.complete(result, { headers, status, elapsedMs: Math.max(0, Date.now() - start), bytes })
    return
  }
  // Compatibility with custom engines implementing the original interface.
  const actual = upstreamCost(headers, result.estimatedCost)
  if (actual === undefined) return
  const adjustment = engine.reconcile(result.paymentHash, actual, result.reconcileId)
  if (adjustment.adjusted) result.headers['X-Credit-Balance'] = String(adjustment.newBalance)
}

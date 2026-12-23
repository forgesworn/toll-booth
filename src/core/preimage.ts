// src/core/preimage.ts
import { createHash, timingSafeEqual } from 'node:crypto'

/** Whether this preimage proves payment of the invoice with this payment hash. */
export function isValidLightningPreimage(preimage: unknown, paymentHash: string): preimage is string {
  if (typeof preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(preimage)) return false
  const expected = Buffer.from(paymentHash, 'hex')
  const computed = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest()
  return expected.length === computed.length && timingSafeEqual(computed, expected)
}

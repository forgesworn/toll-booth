import { createHash } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { isValidLightningPreimage } from './preimage.js'

describe('isValidLightningPreimage', () => {
  const preimage = '1a'.repeat(32)
  const hash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')

  it('accepts only the preimage of this payment hash', () => {
    expect(isValidLightningPreimage(preimage, hash)).toBe(true)
    expect(isValidLightningPreimage(preimage.toUpperCase(), hash)).toBe(true)
    for (const other of [undefined, null, 1, '', 'not hex', preimage.slice(2), preimage + '1a', '1b'.repeat(32)]) {
      expect(isValidLightningPreimage(other, hash)).toBe(false)
    }
  })

  it('refuses a payment hash of the wrong length instead of throwing', () => {
    expect(isValidLightningPreimage(preimage, hash.slice(2))).toBe(false)
    expect(isValidLightningPreimage(preimage, '')).toBe(false)
  })
})

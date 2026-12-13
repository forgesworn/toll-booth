import { createHash, randomBytes } from 'node:crypto'
import type { Currency, RailVerifyResult } from './payment-rail.js'
import type { StorageBackend } from '../storage/interface.js'
import type { TollBoothCoreConfig, TollBoothResult } from './types.js'
import { observe } from './observe.js'

export interface PaymentReceipt {
  id: string
  rail: string
  currency: Currency
  mode: RailVerifyResult['mode']
  estimate: number
  charged: number
  createdAt: number
  status: 'pending' | 'final'
  balance?: number
}

export interface ReceiptRecord extends Omit<PaymentReceipt, 'balance'> {
  paymentHash: string
  endpoint: string
}

/** Operations run synchronously in the same transaction as the credit ledger. */
export interface ReceiptStore {
  atomic<T>(fn: () => T): T
  put(record: ReceiptRecord): void
  get(id: string): ReceiptRecord | undefined
  pending(): ReceiptRecord[]
}

export interface PaymentOperations {
  pendingPayments(): ReceiptRecord[]
  resolvePayment(id: string, actualCost: number): PaymentReceipt | undefined
}

function receiptId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function publicReceipt(storage: StorageBackend, record: ReceiptRecord): PaymentReceipt {
  const { id, mode, rail, currency, estimate, charged, status, createdAt, paymentHash } = record
  const balance = mode === 'credit' ? storage.balance(paymentHash, currency)
    : mode === 'session' ? storage.getSession(paymentHash)?.balanceSats : undefined
  return { id, mode, rail, currency, estimate, charged, status, createdAt, balance }
}

export function receiptHeaders(receipt: PaymentReceipt) {
  return {
    'X-Payment-Receipt': Buffer.from(JSON.stringify(receipt)).toString('base64url'),
    'Cache-Control': 'private, no-store',
  }
}

export function createJournal(config: TollBoothCoreConfig) {
  const storage = config.storage
  const store = storage.receipts
  if (!store) throw new Error('receipts requires storage with a receipt store')
  return {
    begin(fields: Pick<ReceiptRecord, 'paymentHash' | 'endpoint' | 'mode' | 'rail' | 'currency' | 'estimate'>,
      debit: () => boolean) {
      const token = randomBytes(32).toString('hex')
      const id = receiptId(token)
      const record: ReceiptRecord = {
        ...fields, id, createdAt: Date.now(), status: 'pending', charged: fields.estimate,
      }
      return store.atomic(() => {
        if (!debit()) return undefined
        store.put(record)
        return { id, headers: {
          ...receiptHeaders(publicReceipt(storage, record)),
          'X-Receipt-Token': token, 'X-Toll-Request-Id': id,
        } }
      })
    },
    lookup(auth: string): TollBoothResult {
      const token = /^Receipt ([a-f0-9]{64})$/i.exec(auth)?.[1]
      const record = token && store.get(receiptId(token))
      const headers = { 'Cache-Control': 'private, no-store' }
      if (!record) return { action: 'challenge', status: 401, headers: { ...headers, 'WWW-Authenticate': 'Receipt' },
        body: { error: 'Receipt unavailable' } }
      return { action: 'respond', status: 200, headers, body: { ...publicReceipt(storage, record) } }
    },
    get: (id: string) => store.get(id),
    read(id: string) {
      const record = store.get(id)
      return record && publicReceipt(storage, record)
    },
    pendingPayments: () => store.pending(),
    resolve(id: string, actual: number) {
      const outcome = store.atomic(() => {
        const record = store.get(id)
        if (!record || record.status !== 'pending') return
        if (!Number.isSafeInteger(actual) || actual < 0 || actual > record.estimate * 10) return
        if (record.mode !== 'credit' && actual !== record.estimate) return
        let delta = 0
        if (actual !== record.estimate) {
          const { paymentHash, currency, estimate } = record
          const before = storage.balance(paymentHash, currency)
          const after = storage.adjustCredits(paymentHash, estimate - actual, currency)
          delta = after - before // Additional charges stop at the available balance.
        }
        const final = { ...record, charged: record.estimate - delta, status: 'final' as const }
        store.put(final)
        return { receipt: publicReceipt(storage, final), delta, endpoint: record.endpoint }
      })
      if (outcome?.delta) {
        const { receipt, endpoint, delta } = outcome
        observe(config.onAdjustment, { rail: receipt.rail, currency: receipt.currency, endpoint, delta: -delta })
      }
      return outcome
    },
  }
}

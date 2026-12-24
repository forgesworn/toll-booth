// src/index.ts

// Booth class (main API)
export { Booth } from './booth.js'
export type { AdapterType, BoothOptions } from './booth.js'

// Core engine (power users)
export { createTollBooth } from './core/toll-booth.js'
export type { TollBoothEngine } from './core/toll-booth.js'
export type { TollBoothRequest, TollBoothResult, TollBoothCoreConfig, ReconcileResult } from './core/types.js'

export { cataloguePath, openApiPath, receiptPath, priceCatalogue, pricingFromOpenApi, withPaymentMetadata } from './core/discovery.js'
export type { PaymentOperations, PaymentReceipt, ReceiptRecord, ReceiptStore } from './core/receipts.js'
export type { PriceCatalogue } from './core/discovery.js'
export type { PricingOptions, ResponseMetrics } from './core/types.js'

// Core handlers
export { handleCreateInvoice } from './core/create-invoice.js'
export type { CreateInvoiceDeps } from './core/create-invoice.js'
export { handleInvoiceStatus, renderInvoiceStatusHtml } from './core/invoice-status.js'
export type { InvoiceStatusDeps } from './core/invoice-status.js'
export { handleCashuRedeem, REDEEM_LEASE_MS } from './core/cashu-redeem.js'
export type { CashuRedeemDeps } from './core/cashu-redeem.js'

// Storage
export type { StorageBackend, StoredInvoice, DebitResult, SecondPayment } from './storage/interface.js'
export { sqliteStorage } from './storage/sqlite.js'
export type { SqliteStorageConfig } from './storage/sqlite.js'
export { memoryStorage } from './storage/memory.js'

// Adapters
export { createExpressMiddleware, createExpressInvoiceStatusHandler, createExpressCreateInvoiceHandler, createExpressCashuHandler } from './adapters/express.js'
export type { ExpressMiddlewareConfig } from './adapters/express.js'
export { createWebStandardMiddleware, createWebStandardInvoiceStatusHandler, createWebStandardCreateInvoiceHandler, createWebStandardCashuHandler } from './adapters/web-standard.js'
export type { WebStandardHandler, WebStandardMiddlewareConfig } from './adapters/web-standard.js'
// Hono adapter types (implementation at @forgesworn/toll-booth/hono)
export type { HonoTollBoothConfig, HonoTollBooth, PaymentAppConfig, TollBoothEnv } from './adapters/hono.js'

// Payment rails
export type { PaymentRail, PriceInfo, PricingEntry, TieredPricing, ChallengeFragment, RailVerifyResult, SettleResult, Currency } from './core/payment-rail.js'
export { normalisePricing, normalisePricingTable, normalisePath, isTieredPricing } from './core/payment-rail.js'
export { canonicalisePath } from './core/request-path.js'
export { createL402Rail } from './core/l402-rail.js'
export type { L402RailConfig } from './core/l402-rail.js'
export { createX402Rail, x402Facilitator } from './core/x402-rail.js'
export type { X402SettlementClient, X402RailConfig, X402Facilitator, X402Payment, X402VerifyResult, X402ChallengeWire, X402PaymentWire, X402PaymentRequirements } from './core/x402-types.js'
export { DEFAULT_USDC_ASSETS, X402_VERSION } from './core/x402-types.js'
export { createXCashuRail } from './core/xcashu-rail.js'
export type { XCashuConfig } from './types.js'
export { meltToLightning } from './core/melt-to-lightning.js'
export type { MeltResult } from './core/melt-to-lightning.js'
export { createLnurlcashRail, encodeLnurlcashRequest, LNURLCASH_REQUEST_PREFIX } from './core/lnurlcash-rail.js'
export type { LnurlcashRailConfig, ReceivedNote } from './types.js'
export { meltNoteToLightning } from './core/melt-note-to-lightning.js'
export type { MeltNoteResult } from './core/melt-note-to-lightning.js'
export { createIETFPaymentRail, computeChallengeId, verifyChallengeId, buildReceiptHeader, encodeJCS } from './core/ietf-payment.js'
export type { IETFPaymentRailConfig, IETFChallengeParams, IETFCredential, IETFReceipt, LightningChargeRequest, LightningChargePayload, ReceiptOptions } from './core/ietf-payment.js'
export type { IETFPaymentConfig, SessionConfig } from './types.js'

// IETF Payment — session intent
export { createIETFSessionRail } from './core/ietf-session.js'
export type { IETFSessionRailConfig, SessionEvent, SessionChallengeRequest, SessionOpenPayload, SessionBearerPayload, SessionTopUpPayload, SessionClosePayload } from './core/ietf-session.js'

// Utilities
export { mintMacaroon, verifyMacaroon, parseCaveats } from './macaroon.js'
export type { VerifyContext, VerifyResult } from './macaroon.js'
export { FreeTier, CreditFreeTier } from './free-tier.js'
export type { IFreeTier } from './free-tier.js'
export { StatsCollector } from './stats.js'
export { renderPaymentPage, renderErrorPage } from './payment-page.js'

// Geo-fencing
export { OFAC_SANCTIONED, isBlockedCountry } from './geo-fence.js'

export { paymentSimulator } from './backends/simulator.js'
export { checkBackend, failoverBackend } from './backends/failover.js'
export type { InvoiceRoutes } from './backends/failover.js'

// Backends (re-exported for convenience — prefer subpath imports for tree-shaking)
export { phoenixdBackend } from './backends/phoenixd.js'
export type { PhoenixdConfig } from './backends/phoenixd.js'
export { lndBackend } from './backends/lnd.js'
export type { LndConfig } from './backends/lnd.js'
export { clnBackend } from './backends/cln.js'
export type { ClnConfig } from './backends/cln.js'
export { lnbitsBackend } from './backends/lnbits.js'
export type { LNbitsConfig } from './backends/lnbits.js'
export { btcpayBackend } from './backends/btcpay.js'
export type { BTCPayConfig } from './backends/btcpay.js'
export { nwcBackend } from './backends/nwc.js'
export type { NwcConfig } from './backends/nwc.js'

// Types
export type {
  LightningBackend, Invoice, InvoiceStatus, PricingTable, BoothConfig,
  CreditTier, PaymentEvent, RequestEvent, ChallengeEvent, EventHandler,
} from './types.js'
export type { BoothStats, UsageTotal, UsageStore } from './stats.js'

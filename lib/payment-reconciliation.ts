import { createServerClient } from '@/lib/supabase'

export type PaymentSource = 'main' | 'shop' | 'results_checker'
export type ReconState =
  | 'reconciled' | 'paid_unsettled' | 'mismatch' | 'in_flight' | 'failed' | 'unknown'
export type DbState = 'processed' | 'pending' | 'missing' | 'failed'

type ProcessorResult = {
  success: boolean
  isDuplicate?: boolean
  alreadyProcessed?: boolean
  error?: string
  orderId?: string
}

const REFERENCE_SHAPE = /^[A-Za-z0-9_-]{6,90}$/

/** Pure: prefix → source. Mirrors the webhook + verify-pending cron. */
export function routeReference(reference: string): { source: PaymentSource } {
  if (reference.startsWith('RC-')) return { source: 'results_checker' }
  if (reference.startsWith('SHOP-')) return { source: 'shop' }
  return { source: 'main' }
}

/** Pure: Paystack status × our DB state → reconciliation state. */
export function deriveReconState(paystackStatus: string | undefined, dbState: DbState): ReconState {
  const ps = (paystackStatus || '').toLowerCase()
  if (ps === 'success') {
    if (dbState === 'processed') return 'reconciled'
    if (dbState === 'failed') return 'mismatch'
    return 'paid_unsettled' // missing or pending → can be reconciled
  }
  if (ps === 'failed' || ps === 'abandoned' || ps === 'reversed') return 'failed'
  if (ps === 'pending' || ps === 'ongoing' || ps === 'processing') return 'in_flight'
  return 'unknown'
}

export function isValidReferenceShape(reference: string): boolean {
  return REFERENCE_SHAPE.test(reference)
}

export { fetchPaystackStatus } from '@/lib/payments/gateway/paystack-status'
export type { PaystackStatusResult } from '@/lib/payments/gateway/paystack-status'
import { checkReferenceStatus } from '@/lib/payments/gateway'

export interface VerifyResult {
  ok: boolean
  reference: string
  source: PaymentSource
  paystackStatus?: string
  amount?: number          // GHS
  processed: boolean
  alreadyProcessed?: boolean
  error?: string
}

/**
 * Verify a reference with Paystack, then route to the matching idempotent processor.
 * Safe to call repeatedly — every processor guards against double-processing.
 */
export async function verifyAndProcessReference(reference: string): Promise<VerifyResult> {
  const { source } = routeReference(reference)
  if (!isValidReferenceShape(reference)) {
    return { ok: false, reference, source, processed: false, error: 'Invalid reference' }
  }
  // Ask the gateway this payment was charged on (Paystack, or Moolre for a Moolre payment), never the current toggle.
  const gs = await checkReferenceStatus(reference)
  if (gs.state === 'unreachable') {
    return { ok: false, reference, source, processed: false, error: 'Could not reach the payment provider' }
  }
  const paystackStatus = gs.providerStatus ?? gs.state // field name kept: admin pages read `paystackStatus`
  const tx = gs.tx as any
  const amount = tx ? Number(tx.amount) / 100 : undefined

  if (gs.state !== 'success' || !tx) {
    return { ok: true, reference, source, paystackStatus, amount, processed: false }
  }

  const metadata = (tx && tx.metadata) || {}
  try {
    if (source === 'results_checker') {
      const { processRCShopOrder } = await import('@/lib/results-checker-service')
      const r: ProcessorResult = await processRCShopOrder(reference, metadata, tx.amount || 0)
      return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, alreadyProcessed: r?.isDuplicate, error: r?.success ? undefined : r?.error }
    }
    if (source === 'shop') {
      const { processShopOrder } = await import('@/lib/shop-order-processor')
      const r: ProcessorResult = await processShopOrder(reference, metadata, tx.amount || 0, metadata.slug || metadata.shop_slug)
      return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, alreadyProcessed: r?.isDuplicate, error: r?.success ? undefined : r?.error }
    }
    // Storefront AFA registrations (SHOPAFA-) have their own processor, not wallet_payments.
    if (reference.startsWith('SHOPAFA-')) {
      const { processShopAfaOrder } = await import('@/lib/shop-afa-order-processor')
      const r: ProcessorResult = await processShopAfaOrder(reference, metadata, tx.amount || 0, metadata.shop_slug)
      return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, alreadyProcessed: r?.isDuplicate, error: r?.success ? undefined : r?.error }
    }
    // Direct USSD purchases have their own pending table, not wallet_payments.
    if (reference.startsWith('USSD-')) {
      const { processUssdOrder } = await import('@/lib/ussd/order')
      const r: ProcessorResult = await processUssdOrder(reference, tx.amount || 0)
      return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, error: r?.success ? undefined : r?.error }
    }
    // main
    if (metadata?.upgrade_type === 'dealer') {
      const { processCompletedDealerUpgradePayment } = await import('@/lib/dealer-payments')
      const r: ProcessorResult = await processCompletedDealerUpgradePayment(reference, tx)
      return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, alreadyProcessed: r?.alreadyProcessed }
    }
    if (metadata?.upgrade_type === 'agent') {
      const { processCompletedUpgradePayment } = await import('@/lib/payments')
      const r: ProcessorResult = await processCompletedUpgradePayment(reference, tx)
      return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, alreadyProcessed: r?.alreadyProcessed }
    }
    const { processCompletedWalletPayment } = await import('@/lib/payments')
    const r: ProcessorResult = await processCompletedWalletPayment(reference, tx)
    return { ok: !!r?.success, reference, source, paystackStatus, amount, processed: !!r?.success, alreadyProcessed: r?.alreadyProcessed }
  } catch (e: any) {
    console.error('[payment-reconciliation] processor error:', e)
    return { ok: false, reference, source, paystackStatus, amount, processed: false, error: 'Processing failed' }
  }
}

/**
 * Best-effort audit log. Never throws — if the table isn't migrated yet, it no-ops.
 * `detail` should contain only ids/status/outcome — never raw Paystack payloads (PII).
 */
export async function logAdminPaymentAction(
  adminId: string,
  action: 'verify' | 'reconcile' | 'retry_fulfillment' | 'run_check',
  info: { reference?: string; source?: PaymentSource; outcome?: string; detail?: any },
): Promise<void> {
  if (!adminId) return
  try {
    const db = createServerClient() as any
    await db.from('admin_payment_actions').insert({
      admin_id: adminId,
      action,
      reference: info.reference ?? null,
      source: info.source ?? null,
      outcome: info.outcome ?? null,
      detail: info.detail ?? null,
    })
  } catch (e) {
    console.error('[payment-reconciliation] audit log failed:', e)
  }
}

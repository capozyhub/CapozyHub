/**
 * Recovers storefront payments that Paystack confirmed but we never finished.
 *
 * SHOP-, SHOPAFA- and RC- payments have no wallet_payments row, so the pending-payment runner
 * cannot see them. If the webhook failed and the buyer closed the page, nothing else would
 * ever create the order. This asks Paystack for recent successful transactions and runs the
 * normal idempotent processor for any whose order is missing, or (for SHOP-) still open so a
 * missing log row or profit credit is repaired.
 */
import { verifyAndProcessReference } from '@/lib/payment-reconciliation'
import { findUnfinishedPayments } from '@/lib/payments/unfinished'

const PREFIX = /^(SHOP|SHOPAFA|RC)-/
const WINDOW_HOURS = 3
/** Leave brand-new payments to the webhook and the buyer's own page. */
const MIN_AGE_MS = 3 * 60 * 1000
const MAX_PER_RUN = 25
const MAX_PAGES = 3
/** Stay well inside the function's 60s limit. */
const TIME_BUDGET_MS = 40_000

export interface ShopSweepResult { listed: number; candidates: number; processed: number; failed: number; unreachable: boolean; lookupErrors: number }

export async function sweepShopPayments(db: any): Promise<ShopSweepResult> {
    const startedAt = Date.now()
    const result: ShopSweepResult = { listed: 0, candidates: 0, processed: 0, failed: 0, unreachable: false, lookupErrors: 0 }
    const key = process.env.PAYSTACK_SECRET_KEY
    if (!key) return { ...result, unreachable: true }

    const from = new Date(Date.now() - WINDOW_HOURS * 3600_000).toISOString()
    const cutoff = Date.now() - MIN_AGE_MS
    const refs: string[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
        let txns: any[]
        try {
            const res = await fetch(`https://api.paystack.co/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(from)}`, {
                headers: { Authorization: `Bearer ${key}` },
                signal: AbortSignal.timeout(15_000),
            })
            const json = await res.json()
            if (!res.ok || !json?.status) return { ...result, unreachable: page === 1 }
            txns = json.data ?? []
        } catch {
            return { ...result, unreachable: page === 1 }
        }
        for (const t of txns) {
            if (typeof t.reference === 'string' && PREFIX.test(t.reference)
                && new Date(t.paid_at || t.paidAt || t.created_at || 0).getTime() < cutoff) refs.push(t.reference)
        }
        if (txns.length < 100) break
    }
    result.listed = refs.length
    if (!refs.length) return result

    const { missing, open, lookupErrors } = await findUnfinishedPayments(db, refs)
    result.lookupErrors = lookupErrors

    const todo = [...missing, ...open].slice(0, MAX_PER_RUN)
    result.candidates = todo.length
    for (const reference of todo) {
        if (Date.now() - startedAt > TIME_BUDGET_MS) break
        try {
            const r = await verifyAndProcessReference(reference)
            if (r.ok) result.processed++
            else {
                result.failed++
                console.error(`[shop-payment-sweep] ${reference} not settled: ${r.error ?? 'unknown'}`)
            }
        } catch (e) {
            result.failed++
            console.error(`[shop-payment-sweep] ${reference} threw:`, e)
        }
    }
    return result
}

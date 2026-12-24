/**
 * Settles Moolre payments by asking Moolre, so a callback that never arrives loses nothing.
 *
 * - confirmMoolrePayment: a few checks in the 24 seconds after the prompt goes out.
 * - sweepMoolrePayments: the 15-minute safety net for shop, AFA and results-checker charges.
 *   Direct USSD- purchases are swept by lib/ussd/reconcile.ts.
 *
 * Settling goes through verifyAndProcessReference, which asks Moolre again and is idempotent.
 */
import { findUnfinishedPayments } from '@/lib/payments/unfinished'
import type { GatewayStatus } from '@/lib/payments/gateway/types'

export interface RecoveryDeps {
    check(reference: string): Promise<GatewayStatus>
    settle(reference: string): Promise<{ ok: boolean; error?: string }>
    sleep?(ms: number): Promise<void>
}

/**
 * The sweep leaves older charges alone: those customers may since have been served or refunded,
 * so an admin recovers each one from /admin/payments.
 */
export const MOOLRE_SWEEP_FROM = '2026-12-24T07:00:00.000Z'

/**
 * 24 seconds in all. The USSD function stops at 60, and settling sends the order to the supplier,
 * so it must not start late. Whatever is still open then is left to the callback and the sweep.
 */
const CONFIRM_DELAYS_MS = [8_000, 8_000, 8_000]
const WINDOW_MS = 48 * 3600_000
/** Leave a brand-new charge to the quick check above. */
const MIN_AGE_MS = 2 * 60_000
const MAX_PER_RUN = 25
const TIME_BUDGET_MS = 20_000

/** The real thing. Loaded on use, so tests of the logic above need no provider or database. */
export const liveRecoveryDeps: RecoveryDeps = {
    check: async (reference) => (await import('@/lib/payments/gateway')).checkReferenceStatus(reference),
    settle: async (reference) => (await import('@/lib/payment-reconciliation')).verifyAndProcessReference(reference),
}

export async function confirmMoolrePayment(reference: string, deps: RecoveryDeps): Promise<'settled' | 'failed' | 'open'> {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
    for (const delay of CONFIRM_DELAYS_MS) {
        await sleep(delay)
        const status = await deps.check(reference)
        if (status.state === 'failed') return 'failed'
        if (status.state !== 'success') continue
        const settled = await deps.settle(reference)
        if (settled.ok) return 'settled'
        console.error(`[Moolre recovery] ${reference} is paid but not settled: ${settled.error ?? 'unknown'}`)
        break // once only: another try here would raise the same refund alert again
    }
    return 'open'
}

export async function sweepMoolrePayments(db: any, deps: RecoveryDeps, now = Date.now()) {
    const startedAt = Date.now()
    const result = { checked: 0, settled: 0, closed: 0, errors: 0, lookupErrors: 0 }
    const since = new Date(Math.max(now - WINDOW_MS, Date.parse(MOOLRE_SWEEP_FROM))).toISOString()

    const { data, error } = await db.from('payment_gateway_refs')
        .select('reference, context')
        .eq('gateway', 'moolre')
        .or('reference.like.SHOP-%,reference.like.SHOPAFA-%,reference.like.RC-%')
        .gte('created_at', since)
        .lt('created_at', new Date(now - MIN_AGE_MS).toISOString())
        .order('created_at', { ascending: false })
        .limit(1000)
    if (error) {
        console.error('[Moolre recovery] could not list charges:', error.message)
        return { ...result, errors: 1 }
    }

    const open = (data ?? []).filter((r: any) => !r.context?.sweepClosed)
    const unfinished = await findUnfinishedPayments(db, open.map((r: any) => r.reference))
    result.lookupErrors = unfinished.lookupErrors
    const wanted = new Set([...unfinished.missing, ...unfinished.open])
    // Never asked first, then the longest ago, so a slow charge cannot crowd out the rest.
    const todo = open.filter((r: any) => wanted.has(r.reference))
        .sort((a: any, b: any) => String(a.context?.sweptAt ?? '').localeCompare(String(b.context?.sweptAt ?? '')))
        .slice(0, MAX_PER_RUN)

    /** Merges into the stored context, re-read so the recorded fee is not overwritten. */
    const remember = async (reference: string, patch: Record<string, unknown>) => {
        const { data: row } = await db.from('payment_gateway_refs').select('context').eq('reference', reference).maybeSingle()
        if (row) await db.from('payment_gateway_refs').update({ context: { ...(row.context ?? {}), ...patch } }).eq('reference', reference)
    }

    for (const { reference } of todo) {
        if (Date.now() - startedAt > TIME_BUDGET_MS) break
        try {
            result.checked++
            const status = await deps.check(reference)
            if (status.state === 'success') {
                const settled = await deps.settle(reference)
                if (settled.ok) result.settled++
                else {
                    result.errors++
                    console.error(`[Moolre recovery] ${reference} is paid but not settled: ${settled.error ?? 'unknown'}`)
                }
                await remember(reference, { sweptAt: new Date(now).toISOString() })
            } else if (status.state === 'failed') {
                result.closed++
                await remember(reference, { sweepClosed: true })
            } else {
                await remember(reference, { sweptAt: new Date(now).toISOString() })
            }
        } catch (e) {
            result.errors++
            console.error(`[Moolre recovery] ${reference} threw:`, e)
        }
    }
    return result
}

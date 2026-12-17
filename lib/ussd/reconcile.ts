/**
 * Catches direct USSD payments whose webhook never arrived. Asks the gateway each one was charged on about each open
 * pending order and settles, or closes, it. Shop USSD sales use SHOP- references and follow
 * the storefront's webhook path.
 */
import { checkReferenceStatus, gatewayFor, type GatewayId, type GatewayStatus } from '@/lib/payments/gateway'
import { processUssdOrder } from './order'

const AGE_OUT_MS = 24 * 60 * 60 * 1000

/**
 * What to do with an open order, given what the gateway it was charged on says.
 * Paystack answers "not found" for a charge it never created, so an old unreachable Paystack row closes.
 * A Moolre lookup failure is transient (or its status call failed), so it never closes a row.
 */
export function reconcileDecision(a: { state: GatewayStatus['state']; gateway: GatewayId; old: boolean }): 'settle' | 'close' | 'leave' {
    if (a.state === 'success') return 'settle'
    if (a.state === 'failed') return 'close'
    if (a.state === 'pending') return a.old ? 'close' : 'leave'
    return a.gateway === 'paystack' && a.old ? 'close' : 'leave'
}

export async function reconcileUssdPayments(db: any, limit = 20) {
    const result = { checked: 0, settled: 0, closed: 0, errors: 0 }
    const { data, error } = await db
        .from('ussd_pending_orders')
        .select('id, payment_reference, created_at')
        .eq('status', 'pending')
        .not('payment_reference', 'is', null)
        .lt('created_at', new Date(Date.now() - 3 * 60 * 1000).toISOString())
        .order('created_at', { ascending: true })
        .limit(limit)
    if (error) {
        console.error('[USSD reconcile] select failed:', error.message)
        return { ...result, errors: 1 }
    }

    /** 'expired' still settles if a late webhook proves the money arrived. */
    const close = async (id: string) => {
        await db.from('ussd_pending_orders').update({ status: 'expired' }).eq('id', id).eq('status', 'pending')
        result.closed++
    }

    for (const row of data ?? []) {
        result.checked++
        const old = Date.now() - new Date(row.created_at).getTime() > AGE_OUT_MS
        // Ask the gateway this order was charged on (Paystack, or Moolre), never the current toggle.
        let gateway: GatewayId
        try { gateway = await gatewayFor(row.payment_reference, db) } catch { result.errors++; continue }
        const status = await checkReferenceStatus(row.payment_reference, { db })
        const action = reconcileDecision({ state: status.state, gateway, old })
        if (action === 'settle' && status.tx) {
            const settled = await processUssdOrder(row.payment_reference, Number(status.tx.amount), db)
            if (settled.success) result.settled++
            else result.errors++
        } else if (action === 'close') {
            // Also leaves the queue a charge the gateway never created, so it cannot starve newer rows.
            await close(row.id)
        }
    }
    return result
}

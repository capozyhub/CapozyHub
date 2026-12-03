/**
 * Catches direct USSD payments whose webhook never arrived. Asks Paystack about each open
 * pending order and settles, or closes, it. Shop USSD sales use SHOP- references and follow
 * the storefront's webhook path.
 */
import { fetchPaystackStatus } from '@/lib/payment-reconciliation'
import { processUssdOrder } from './order'

const TERMINAL = new Set(['failed', 'abandoned', 'reversed'])
const AGE_OUT_MS = 24 * 60 * 60 * 1000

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
        const status = await fetchPaystackStatus(row.payment_reference)
        if (status.paystackStatus === 'success') {
            const settled = await processUssdOrder(row.payment_reference, Number(status.raw?.amount), db)
            if (settled.success) result.settled++
            else result.errors++
        } else if (status.paystackStatus && TERMINAL.has(status.paystackStatus)) {
            await close(row.id)
        } else if (old) {
            // Also covers a charge Paystack never created. Leaves the queue so it cannot starve newer rows.
            await close(row.id)
        }
    }
    return result
}

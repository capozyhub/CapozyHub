/**
 * Settles a direct (non-shop) USSD purchase after Paystack confirms the money. Called by the
 * Paystack webhook for USSD- references. Safe to run twice: orders.reference_code is unique.
 */
import { sendOrderSms } from '@/lib/order-sms'
import { waitUntil } from '@vercel/functions'
import { createServerClient } from '@/lib/supabase'
import { AMOUNT_UNVERIFIED_ERROR, hasProviderAmount } from '@/lib/payment-amount'
import { getAdminOOSNetworks, isNetworkOOS } from '@/lib/network-stock'
import { shouldAutoFulfill } from '@/lib/mashup'
import { sendAdminPushNotification } from '@/lib/push-service'
import { triggerFulfillment } from '@/lib/fulfillment-trigger'
import { recordPendingSubAgentEarning } from '@/lib/sub-agent-earnings'

export type UssdSettleResult = { success: boolean; error?: string; retry?: boolean }

export async function processUssdOrder(reference: string, paidPesewas: number, db: any = createServerClient()): Promise<UssdSettleResult> {
    if (!hasProviderAmount(paidPesewas)) return { success: false, error: AMOUNT_UNVERIFIED_ERROR }

    const { data: pending, error: readError } = await db
        .from('ussd_pending_orders')
        .select('id, mobile, price, status, order_payload')
        .eq('payment_reference', reference)
        .maybeSingle()
    if (readError) return { success: false, error: readError.message, retry: true }
    if (!pending) {
        console.error(`[USSD] paid reference with no pending order: ${reference}`)
        return { success: false, error: 'Unknown reference' }
    }
    if (pending.status === 'fulfilled') return { success: true }
    if (pending.status === 'failed') return { success: false, error: 'Already marked for refund' }

    const p = pending.order_payload
    const expected = Math.round(Number(pending.price) * 100)

    const markFulfilled = () => db
        .from('ussd_pending_orders')
        .update({ status: 'fulfilled', fulfilled_at: new Date().toISOString() })
        .eq('id', pending.id)

    /** A sub-agent price carries the recruiter's margin. Safe to repeat: one row per order. */
    const recordEarning = async () => {
        if (!p.recruiter) return
        await recordPendingSubAgentEarning(db, { orderReference: reference, orderTable: 'orders', ...p.recruiter })
            .catch(e => console.error(`[USSD] ${reference}: recruiter earning not recorded:`, e))
    }

    // An earlier delivery may have created the order and died before marking the row. Look
    // first, so a delivered order can never also be recorded as owing a refund.
    const { data: existing, error: existingError } = await db.from('orders').select('id').eq('reference_code', reference).maybeSingle()
    if (existingError) return { success: false, error: existingError.message, retry: true }
    if (existing) {
        await recordEarning()
        const { error } = await markFulfilled()
        return error ? { success: false, error: error.message, retry: true } : { success: true }
    }

    /** Money arrived but no order will be made: leave a record for a manual refund. */
    const needsRefund = async (reason: string): Promise<UssdSettleResult> => {
        const { error } = await db.from('security_events').insert({
            event_type: 'ussd_paid_unfulfilled',
            reference,
            paid_amount: paidPesewas,
            expected_amount: expected,
            guest_phone: pending.mobile,
            network: p.network,
            order_type: 'data',
            detail: { reason, needs_refund: true },
        })
        if (error) return { success: false, error: error.message, retry: true }
        const { error: markError } = await db.from('ussd_pending_orders').update({ status: 'failed' }).eq('id', pending.id)
        if (markError) return { success: false, error: markError.message, retry: true }
        await sendAdminPushNotification({
            title: 'USSD payment needs a refund',
            body: `${reference}: paid but not delivered (${reason}). Refund ${pending.mobile}.`,
            url: '/admin/ussd',
        }).catch(e => console.error('[USSD] refund alert failed:', e))
        return { success: false, error: reason }
    }

    if (Math.abs(paidPesewas - expected) > 5) return needsRefund('amount_mismatch')
    if (isNetworkOOS(await getAdminOOSNetworks(db), p.network)) return needsRefund('network_out_of_stock')

    const { data: order, error: insertError } = await db
        .from('orders')
        .insert({
            // Never linked to an account: a matching phone number does not prove who paid.
            user_id: null,
            phone_number: p.recipient,
            network: p.network,
            size: p.size,
            price: Number(pending.price),
            cost_price_at_time: p.costPrice,
            role_at_time: p.role ?? 'customer',
            status: 'pending',
            payment_status: 'paid',
            reference_code: reference,
            fulfillment_method: shouldAutoFulfill(p.category) ? 'auto' : 'manual',
            category: p.category,
            source: 'ussd',
        })
        .select('id')
        .single()

    if (insertError && insertError.code !== '23505') return { success: false, error: insertError.message, retry: true }

    await recordEarning()
    const { error: markError } = await markFulfilled()
    if (markError) console.error(`[USSD] ${reference}: order made but pending row not marked:`, markError.message)
    if (insertError) return { success: true } // another delivery of this webhook created the order

    waitUntil(sendOrderSms({ channel: 'web', product: 'data', recipient: p.recipient, reference, size: p.size, network: p.network }))

    if (shouldAutoFulfill(p.category)) {
        waitUntil(triggerFulfillment(order.id, p.network, { email: 'N/A', name: 'USSD customer' }))
    }

    return { success: true }
}

/**
 * Which storefront payments (SHOP-, SHOPAFA-, RC-) still need their processor run: `missing`
 * have no order (or one never marked paid), `open` are shop orders that may need a repair.
 * A table that cannot be read contributes nothing, so unknown never means "run it again".
 */
/** Events that mean "paid, not delivered, refund the customer". */
const REFUND_EVENTS = [
    'shop_paid_unfulfilled', 'shop_ineligible_sub_chain_blocked', 'shop_underwater_order_blocked', 'airtime_amount_mismatch',
    'shop_afa_ineligible_sub_chain_blocked', 'shop_afa_order_creation_failed',
]

/**
 * The references among `refs` already flagged for a refund. Nothing automatic may deliver these:
 * an admin may have refunded the customer. Returns null when the flags cannot be read.
 */
export async function findFlaggedForRefund(db: any, refs: string[]): Promise<Set<string> | null> {
    const { data, error } = await db.from('security_events').select('reference, event_type').in('reference', refs).in('event_type', REFUND_EVENTS)
    if (error) {
        console.error('[unfinished-payments] security_events lookup failed:', error.message)
        return null
    }
    return new Set((data ?? []).map((r: any) => r.reference))
}

export async function findUnfinishedPayments(db: any, refs: string[]) {
    const missing = new Set<string>()
    const open = new Set<string>()
    let lookupErrors = 0

    const starts = (p: string) => refs.filter(r => r.startsWith(p))
    const lookup = async (table: string, column: string, wanted: string[], select: string) => {
        const { data, error } = await db.from(table).select(select).in(column, wanted)
        if (error) {
            lookupErrors++
            console.error(`[unfinished-payments] ${table} lookup failed:`, error.message)
            return null
        }
        return (data ?? []) as any[]
    }

    const shopRefs = starts('SHOP-')
    if (shopRefs.length) {
        const rows = await lookup('shop_orders', 'paystack_reference', shopRefs, 'paystack_reference, status')
        if (rows) {
            const state = new Map<string, string>(rows.map(r => [r.paystack_reference, r.status]))
            for (const r of shopRefs) {
                if (!state.has(r)) missing.add(r)
                else if (['pending', 'queued'].includes(state.get(r)!)) open.add(r)
            }
        }
    }

    const afaRefs = starts('SHOPAFA-')
    if (afaRefs.length) {
        const rows = await lookup('afa_orders', 'paystack_reference', afaRefs, 'paystack_reference')
        if (rows) {
            const have = new Set(rows.map(r => r.paystack_reference))
            for (const r of afaRefs) if (!have.has(r)) missing.add(r)
        }
    }

    const rcRefs = starts('RC-')
    if (rcRefs.length) {
        const rows = await lookup('results_checker_orders', 'reference_code', rcRefs, 'reference_code, payment_status')
        if (rows) {
            const state = new Map<string, string>(rows.map(r => [r.reference_code, r.payment_status]))
            for (const r of rcRefs) {
                // Only an order that never got paid is recoverable; a failed or completed one is left alone.
                if (!state.has(r) || ['pending', 'pending_payment'].includes(state.get(r)!)) missing.add(r)
            }
        }
    }

    if (missing.size) {
        const flagged = await findFlaggedForRefund(db, [...missing])
        if (!flagged) {
            lookupErrors++
            missing.clear()
        } else {
            for (const r of flagged) missing.delete(r)
        }
    }

    return { missing, open, lookupErrors }
}

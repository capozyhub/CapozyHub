import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase'
import { handleMoolreWebhook } from '@/lib/payments/gateway/moolre-webhook'
import { gatewayFor } from '@/lib/payments/gateway'
import { verifyAndProcessReference } from '@/lib/payment-reconciliation'
import { findFlaggedForRefund } from '@/lib/payments/unfinished'

/**
 * Moolre payment callbacks. The signature covers the RAW body, so it is read as text first.
 * Never log the body or the headers.
 */
export async function POST(request: NextRequest) {
    const secret = process.env.MOOLRE_WALLET_SECRET
    if (!secret) {
        console.error('[MoolreWebhook] MOOLRE_WALLET_SECRET is not set')
        return NextResponse.json({ error: 'Not configured' }, { status: 503 })
    }
    const rawBody = await request.text()
    const db = createServerClient() as any
    const signature = request.headers.get('x-moolre-signature')
    const out = await handleMoolreWebhook({
        rawBody,
        signature,
        eventId: request.headers.get('x-moolre-event-id'),
        deps: {
            secret,
            seen: async (id) => !!(await db.from('moolre_webhook_events').select('event_id').eq('event_id', id).maybeSingle()).data,
            record: async (id, event, reference) => {
                const { error } = await db.from('moolre_webhook_events').upsert({ event_id: id, event, reference }, { onConflict: 'event_id', ignoreDuplicates: true })
                // Settlement is idempotent, so a lost record only costs a repeat check. Say so rather than hide it.
                if (error) console.error('[MoolreWebhook] could not record event:', error.message)
                // Housekeeping: Moolre stops retrying after 72 hours, so two weeks is plenty.
                if (Math.random() < 0.05) {
                    await db.from('moolre_webhook_events').delete().lt('received_at', new Date(Date.now() - 14 * 24 * 3600_000).toISOString())
                }
            },
            gatewayFor: (ref) => gatewayFor(ref, db),
            settle: async (ref) => {
                // Flagged for a refund: an admin handles it, so tell Moolre to stop retrying.
                const flagged = await findFlaggedForRefund(db, [ref])
                if (!flagged) return { ok: false, processed: false, error: 'Could not read refund flags' }
                if (flagged.has(ref)) return { ok: true, processed: true }
                const r = await verifyAndProcessReference(ref)
                return { ok: r.ok, processed: r.processed, error: r.error }
            },
        },
    })
    // Say why a callback was refused, without recording what was in it.
    if (out.status === 400) {
        console.warn(`[MoolreWebhook] refused: ${out.body.error} (signature header ${signature ? 'present' : 'missing'})`)
    }
    return NextResponse.json(out.body, { status: out.status })
}

import { verifyMoolreSignature } from './moolre-signature'

export interface MoolreWebhookDeps {
    secret: string
    nowSec?: number
    seen(eventId: string): Promise<boolean>
    record(eventId: string, event: string, reference: string | null): Promise<void>
    gatewayFor(reference: string): Promise<'paystack' | 'moolre'>
    /** Asks Moolre for the real status, then settles through the shared idempotent processors. */
    settle(reference: string): Promise<{ ok: boolean; processed: boolean; error?: string }>
}

/**
 * A Moolre callback is a hint, never proof. A paid event makes us ask Moolre, then settle through the
 * same processors the status poll uses. A failed event never moves money.
 */
export async function handleMoolreWebhook(a: {
    rawBody: string
    signature: string | null
    eventId: string | null
    deps: MoolreWebhookDeps
}): Promise<{ status: number; body: Record<string, unknown> }> {
    const { deps } = a
    if (!verifyMoolreSignature({ header: a.signature, rawBody: a.rawBody, secret: deps.secret, nowSec: deps.nowSec })) {
        return { status: 400, body: { error: 'Invalid signature' } }
    }
    let evt: any
    try { evt = JSON.parse(a.rawBody) } catch { return { status: 400, body: { error: 'Invalid body' } } }
    // The event id inside the signed body cannot be swapped by whoever replays a captured request;
    // the header is only a fallback for a body that carries none.
    const eventId: string | null = typeof evt?.event_id === 'string' && evt.event_id ? evt.event_id : a.eventId
    if (!eventId) return { status: 400, body: { error: 'Missing event id' } }

    // Already handled: answer 2xx so Moolre stops retrying.
    if (await deps.seen(eventId)) return { status: 200, body: { received: true } }

    const event = String(evt?.event ?? '')
    const reference: string | null = typeof evt?.data?.externalref === 'string' ? evt.data.externalref : null

    if (event === 'payment.succeeded') {
        if (!reference) return { status: 200, body: { received: true } }
        // Not one of ours (a Paystack payment, or an unknown reference): nothing to settle.
        let gateway: 'paystack' | 'moolre'
        try { gateway = await deps.gatewayFor(reference) } catch { return { status: 503, body: { error: 'Try again' } } }
        if (gateway !== 'moolre') return { status: 200, body: { received: true } }
        const r = await deps.settle(reference)
        // Not settled yet (status still pending, Moolre unreachable, a processing error): 503 so Moolre retries.
        if (!r.ok || !r.processed) return { status: 503, body: { error: 'Not settled yet' } }
    }
    await deps.record(eventId, event, reference)
    return { status: 200, body: { received: true } }
}

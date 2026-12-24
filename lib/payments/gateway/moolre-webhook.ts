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
    // A callback carries event_id and event at the top; a webhook carries them inside data.
    const signedId = evt?.event_id ?? evt?.data?.event_id
    const eventId: string | null = typeof signedId === 'string' && signedId ? signedId : a.eventId
    if (!eventId) return { status: 400, body: { error: 'Missing event id' } }

    // Already handled: answer 2xx so Moolre stops retrying.
    if (await deps.seen(eventId)) return { status: 200, body: { received: true } }

    const event = String(evt?.event ?? evt?.data?.event ?? '')
    // A callback names one payment in data.externalref; a webhook lists them in data.hooks[].data.
    const hooks: any[] = Array.isArray(evt?.data?.hooks) ? evt.data.hooks : [{ data: evt?.data }]
    const references: string[] = hooks.map(h => h?.data?.externalref).filter((r: unknown): r is string => typeof r === 'string' && !!r)
    const reference: string | null = references[0] ?? null

    if (event === 'payment.succeeded') {
        for (const ref of references) {
            // Not one of ours (a Paystack payment, or an unknown reference): nothing to settle.
            let gateway: 'paystack' | 'moolre'
            try { gateway = await deps.gatewayFor(ref) } catch { return { status: 503, body: { error: 'Try again' } } }
            if (gateway !== 'moolre') continue
            const r = await deps.settle(ref)
            // Not settled yet (status still pending, Moolre unreachable, a processing error): 503 so Moolre retries.
            if (!r.ok || !r.processed) return { status: 503, body: { error: 'Not settled yet' } }
        }
    }
    await deps.record(eventId, event, reference)
    return { status: 200, body: { received: true } }
}

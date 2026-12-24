/**
 * Guard test: Moolre webhook signature and handler.
 * Run: npx tsx scripts/test-moolre-webhook.ts
 */
import assert from 'node:assert/strict'
import { signMoolre, verifyMoolreSignature } from '../lib/payments/gateway/moolre-signature'
import { handleMoolreWebhook, type MoolreWebhookDeps } from '../lib/payments/gateway/moolre-webhook'

// ── signature ────────────────────────────────────────────────────────────────
const secret = 'whsec_test'
const body = '{"event":"payment.succeeded","data":{"externalref":"USSD-ABC123"}}'
const t = 1_800_000_000
const good = `t=${t},v1=${signMoolre(secret, t, body)}`

assert.equal(verifyMoolreSignature({ header: good, rawBody: body, secret, nowSec: t + 10 }), true)
assert.equal(verifyMoolreSignature({ header: good, rawBody: body + ' ', secret, nowSec: t }), false, 'body tampered')
assert.equal(verifyMoolreSignature({ header: good, rawBody: body, secret: 'other', nowSec: t }), false, 'wrong secret')
assert.equal(verifyMoolreSignature({ header: good, rawBody: body, secret, nowSec: t + 301 }), false, 'too old')
assert.equal(verifyMoolreSignature({ header: good, rawBody: body, secret, nowSec: t - 301 }), false, 'too far in the future')
assert.equal(verifyMoolreSignature({ header: null, rawBody: body, secret, nowSec: t }), false)
assert.equal(verifyMoolreSignature({ header: 't=abc,v1=zz', rawBody: body, secret, nowSec: t }), false)
assert.equal(verifyMoolreSignature({ header: `t=${t}`, rawBody: body, secret, nowSec: t }), false, 'no v1')
assert.equal(verifyMoolreSignature({ header: good, rawBody: body, secret: '', nowSec: t }), false, 'empty secret')
// several v1 values (secret rotation): any match is accepted
assert.equal(verifyMoolreSignature({ header: `t=${t},v1=deadbeef,v1=${signMoolre(secret, t, body)}`, rawBody: body, secret, nowSec: t }), true)

// ── handler ──────────────────────────────────────────────────────────────────
function deps(over: Partial<MoolreWebhookDeps> = {}) {
    const rec = { settled: [] as string[], recorded: [] as string[] }
    const d: MoolreWebhookDeps = {
        secret, nowSec: t,
        seen: async () => false,
        record: async (id) => { rec.recorded.push(id) },
        gatewayFor: async () => 'moolre',
        settle: async (ref) => { rec.settled.push(ref); return { ok: true, processed: true } },
        ...over,
    }
    return { d, rec }
}
const sign = (raw: string) => `t=${t},v1=${signMoolre(secret, t, raw)}`

/** The account Webhook URL sends the same payment in a different shape. */
async function webhookShape() {
    const raw = JSON.stringify({ status: 1, code: 'P01', data: { event: 'payment.succeeded', event_id: 'evt_hook', hooks: [{ data: { externalref: 'SHOP-HOOK1' } }, { data: { externalref: 'SHOP-HOOK2' } }] } })
    const { d, rec } = deps()
    const out = await handleMoolreWebhook({ rawBody: raw, signature: sign(raw), eventId: null, deps: d })
    assert.equal(out.status, 200)
    assert.deepEqual(rec.settled, ['SHOP-HOOK1', 'SHOP-HOOK2'])
    assert.deepEqual(rec.recorded, ['evt_hook'])
}
webhookShape().catch(e => { console.error(e); process.exit(1) })
const succeeded = JSON.stringify({ event: 'payment.succeeded', data: { externalref: 'USSD-ABC123', txstatus: 1 } })
const failed = JSON.stringify({ event: 'payment.failed', data: { externalref: 'USSD-ABC123', txstatus: 2, reason: 'X' } })

async function main() {
    // bad signature: 400, nothing settled
    { const { d, rec } = deps(); const r = await handleMoolreWebhook({ rawBody: succeeded, signature: 't=1,v1=00', eventId: 'e1', deps: d }); assert.equal(r.status, 400); assert.equal(rec.settled.length, 0) }
    // missing event id: 400
    { const { d } = deps(); assert.equal((await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: null, deps: d })).status, 400) }
    // paid event on a Moolre payment: settles once and records the event
    { const { d, rec } = deps(); const r = await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: 'e1', deps: d }); assert.equal(r.status, 200); assert.deepEqual(rec.settled, ['USSD-ABC123']); assert.deepEqual(rec.recorded, ['e1']) }
    // replay of a handled event: 200 and no second settle
    { const { d, rec } = deps({ seen: async () => true }); const r = await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: 'e1', deps: d }); assert.equal(r.status, 200); assert.equal(rec.settled.length, 0) }
    // Moolre says paid but the status check is not success yet: 503 so Moolre retries, event not recorded
    { const { d, rec } = deps({ settle: async () => ({ ok: true, processed: false }) }); const r = await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: 'e1', deps: d }); assert.equal(r.status, 503); assert.equal(rec.recorded.length, 0) }
    // unreachable / processing error: 503
    { const { d } = deps({ settle: async () => ({ ok: false, processed: false, error: 'x' }) }); assert.equal((await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: 'e1', deps: d })).status, 503) }
    // failed event: never a money action
    { const { d, rec } = deps(); const r = await handleMoolreWebhook({ rawBody: failed, signature: sign(failed), eventId: 'e2', deps: d }); assert.equal(r.status, 200); assert.equal(rec.settled.length, 0); assert.deepEqual(rec.recorded, ['e2']) }
    // a reference that is not a Moolre payment: acknowledged, nothing settled
    { const { d, rec } = deps({ gatewayFor: async () => 'paystack' }); const r = await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: 'e1', deps: d }); assert.equal(r.status, 200); assert.equal(rec.settled.length, 0) }
    // registry read error: 503 (retry), never a silent drop
    { const { d } = deps({ gatewayFor: async () => { throw new Error('db') } }); assert.equal((await handleMoolreWebhook({ rawBody: succeeded, signature: sign(succeeded), eventId: 'e1', deps: d })).status, 503) }
    // unknown event name: 200
    { const raw = JSON.stringify({ event: 'something.else', data: {} }); const { d, rec } = deps(); assert.equal((await handleMoolreWebhook({ rawBody: raw, signature: sign(raw), eventId: 'e3', deps: d })).status, 200); assert.equal(rec.settled.length, 0) }
    // correctly signed but not JSON: 400
    { const raw = 'not json'; const { d } = deps(); assert.equal((await handleMoolreWebhook({ rawBody: raw, signature: sign(raw), eventId: 'e4', deps: d })).status, 400) }
    // the event id inside the SIGNED body is what dedupes: a replay with a fresh header id cannot dodge it
    {
        const raw = JSON.stringify({ event: 'payment.succeeded', event_id: 'evt_body1', data: { externalref: 'USSD-ABC123' } })
        const seenIds = new Set<string>()
        const { d, rec } = deps({ seen: async (id) => seenIds.has(id), record: async (id) => { seenIds.add(id) } })
        assert.equal((await handleMoolreWebhook({ rawBody: raw, signature: sign(raw), eventId: 'header-1', deps: d })).status, 200)
        assert.equal((await handleMoolreWebhook({ rawBody: raw, signature: sign(raw), eventId: 'header-2', deps: d })).status, 200)
        assert.equal(rec.settled.length, 1, 'the second delivery is a replay')
        assert.ok(seenIds.has('evt_body1') && !seenIds.has('header-1'))
        // body id, no header: still fine
        const { d: d2 } = deps(); assert.equal((await handleMoolreWebhook({ rawBody: raw, signature: sign(raw), eventId: null, deps: d2 })).status, 200)
    }
    console.log('moolre-webhook: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

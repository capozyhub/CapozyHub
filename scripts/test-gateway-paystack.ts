/**
 * Guard test: the Paystack adapter keeps today's charge/OTP/status behaviour.
 * Run: npx tsx scripts/test-gateway-paystack.ts
 */
import assert from 'node:assert/strict'
import { createPaystackGateway } from '../lib/payments/gateway/paystack'

type Reply = { status?: number; json?: any } | 'throw'
function fakeFetch(replies: Reply[]) {
    const calls: Array<{ url: string; init: any }> = []
    const fn = (async (url: string, init: any) => {
        calls.push({ url: String(url), init })
        const r = replies.shift()
        if (!r || r === 'throw') throw new Error('network')
        return { status: r.status ?? 200, ok: (r.status ?? 200) < 400, json: async () => r.json } as any
    }) as unknown as typeof fetch
    return { fn, calls }
}
const input = { reference: 'WAL-ABC123', amountGhs: 10.5, email: 'a@b.co', phone: '0241234567', network: 'MTN' as const }

async function main() {
    // charge: pay_offline -> prompted, pesewas amount, mobile_money body
    {
        const f = fakeFetch([{ json: { status: true, data: { status: 'pay_offline', display_text: 'Approve on your phone', reference: 'WAL-ABC123' } } }])
        const r = await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).chargeMomo(input)
        assert.equal(r.kind, 'prompted'); assert.equal(r.status, 'pay_offline'); assert.equal(r.displayText, 'Approve on your phone')
        const body = JSON.parse(f.calls[0].init.body)
        assert.equal(body.amount, 1050); assert.equal(body.currency, 'GHS')
        assert.deepEqual(body.mobile_money, { phone: '0241234567', provider: 'MTN' })
        assert.equal(f.calls[0].init.headers.Authorization, 'Bearer sk')
    }
    // charge: metadata is forwarded when given
    {
        const f = fakeFetch([{ json: { status: true, data: { status: 'pending' } } }])
        await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).chargeMomo({ ...input, metadata: { shop_id: 's1' } })
        assert.deepEqual(JSON.parse(f.calls[0].init.body).metadata, { shop_id: 's1' })
    }
    // charge: send_otp -> otp
    {
        const f = fakeFetch([{ json: { status: true, data: { status: 'send_otp', display_text: 'Enter code' } } }])
        const r = await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).chargeMomo(input)
        assert.equal(r.kind, 'otp'); assert.equal(r.status, 'send_otp')
    }
    // charge: failed status and falsy status are definite failures
    {
        const a = await createPaystackGateway({ fetch: fakeFetch([{ json: { status: true, data: { status: 'failed' } } }]).fn, secret: 'sk' }).chargeMomo(input)
        assert.equal(a.kind, 'failed')
        const b = await createPaystackGateway({ fetch: fakeFetch([{ json: { status: false, message: 'bad' } }]).fn, secret: 'sk' }).chargeMomo(input)
        assert.equal(b.kind, 'failed')
    }
    // charge: a network error is UNKNOWN, never failed (a late success webhook must still find a pending row)
    {
        const r = await createPaystackGateway({ fetch: fakeFetch(['throw']).fn, secret: 'sk' }).chargeMomo(input)
        assert.equal(r.kind, 'unknown')
    }
    // otp: accepted / rejected / unavailable
    {
        const ok = await createPaystackGateway({ fetch: fakeFetch([{ json: { status: true, data: { status: 'pay_offline', display_text: 'x' } } }]).fn, secret: 'sk' }).submitOtp({ reference: 'WAL-ABC123', otp: '123456' })
        assert.equal(ok.outcome, 'accepted'); assert.equal(ok.status, 'pay_offline')
        const bad = await createPaystackGateway({ fetch: fakeFetch([{ json: { status: false, message: 'wrong' } }]).fn, secret: 'sk' }).submitOtp({ reference: 'WAL-ABC123', otp: '000000' })
        assert.equal(bad.outcome, 'rejected')
        const down = await createPaystackGateway({ fetch: fakeFetch([{ status: 503, json: {} }]).fn, secret: 'sk' }).submitOtp({ reference: 'WAL-ABC123', otp: '123456' })
        assert.equal(down.outcome, 'unavailable')
        const gone = await createPaystackGateway({ fetch: fakeFetch(['throw']).fn, secret: 'sk' }).submitOtp({ reference: 'WAL-ABC123', otp: '123456' })
        assert.equal(gone.outcome, 'unavailable')
    }
    // status: charge success with amount -> success with tx
    {
        const f = fakeFetch([{ json: { status: true, data: { status: 'success', amount: 1050, metadata: { a: 1 } } } }])
        const s = await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).checkStatus('WAL-ABC123')
        assert.equal(s.state, 'success'); assert.equal(s.tx?.amount, 1050); assert.deepEqual(s.tx?.metadata, { a: 1 })
    }
    // status: a terminal /charge verdict is confirmed with /transaction/verify before it counts as failed
    {
        const f = fakeFetch([
            { json: { status: true, data: { status: 'failed' } } },
            { json: { status: true, data: { status: 'failed', amount: 1050 } } },
        ])
        const s = await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).checkStatus('WAL-ABC123')
        assert.equal(s.state, 'failed'); assert.equal(f.calls.length, 2)
        assert.ok(f.calls[1].url.includes('/transaction/verify/'))
    }
    // status: terminal charge verdict but verify unreachable -> unreachable, never failed
    {
        const f = fakeFetch([{ json: { status: true, data: { status: 'failed' } } }, 'throw'])
        const s = await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).checkStatus('WAL-ABC123')
        assert.equal(s.state, 'unreachable')
    }
    // status: ongoing -> pending
    {
        const f = fakeFetch([{ json: { status: true, data: { status: 'pay_offline' } } }, { json: { status: true, data: { status: 'pending' } } }])
        const s = await createPaystackGateway({ fetch: f.fn, secret: 'sk' }).checkStatus('WAL-ABC123')
        assert.equal(s.state, 'pending')
    }
    console.log('gateway-paystack: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

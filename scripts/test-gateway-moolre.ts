/**
 * Guard test: the Moolre adapter follows Moolre's documented collection flow.
 * Run: npx tsx scripts/test-gateway-moolre.ts
 */
import assert from 'node:assert/strict'
import { createMoolreGateway, MOOLRE_UNKNOWN_CODES, type MoolreContext } from '../lib/payments/gateway/moolre'

type Reply = { status?: number; json?: any } | 'throw'
function fakeFetch(replies: Reply[]) {
    const calls: Array<{ url: string; init: any; body: any; headers: Record<string, string> }> = []
    const fn = (async (url: string, init: any) => {
        calls.push({ url: String(url), init, body: JSON.parse(init.body), headers: init.headers })
        const r = replies.shift()
        if (!r || r === 'throw') throw new Error('network')
        return { status: r.status ?? 200, ok: (r.status ?? 200) < 400, json: async () => r.json } as any
    }) as unknown as typeof fetch
    return { fn, calls }
}
const ctx: MoolreContext = { phone: '0241234567', network: 'MTN', amountGhs: 10.5, metadata: { shop_id: 's1' } }
function gw(replies: Reply[], context: MoolreContext | null = ctx) {
    const f = fakeFetch(replies)
    return { f, g: createMoolreGateway({ fetch: f.fn, user: 'usr', pubkey: 'pk', account: '1000000000001', loadContext: async () => context }) }
}
const input = { reference: 'WAL-ABC123', amountGhs: 10.5, email: 'a@b.co', phone: '0241234567', network: 'MTN' as const }
const ok = (code: string, extra: any = {}) => ({ json: { status: 1, code, message: null, data: null, ...extra } })

async function main() {
    // 1. TR099 -> prompted. First request has NO Idempotency-Key and the documented body.
    {
        const { f, g } = gw([ok('TR099')])
        const r = await g.chargeMomo(input)
        assert.equal(r.kind, 'prompted'); assert.equal(r.status, 'pay_offline')
        assert.equal(f.calls.length, 1)
        assert.equal(f.calls[0].url, 'https://api.moolre.com/open/transact/payment')
        assert.equal(f.calls[0].headers['Idempotency-Key'], undefined)
        assert.equal(f.calls[0].headers['X-API-USER'], 'usr'); assert.equal(f.calls[0].headers['X-API-PUBKEY'], 'pk')
        assert.deepEqual(f.calls[0].body, {
            type: 1, channel: 'MTN', currency: 'GHS', payer: '0241234567', amount: '10.50',
            externalref: 'WAL-ABC123', accountnumber: '1000000000001',
        })
    }
    // 2. channel map
    {
        const a = gw([ok('TR099')]); await a.g.chargeMomo({ ...input, network: 'VOD' }); assert.equal(a.f.calls[0].body.channel, 'TELECEL')
        const b = gw([ok('TR099')]); await b.g.chargeMomo({ ...input, network: 'ATL' }); assert.equal(b.f.calls[0].body.channel, 'AT')
    }
    // 3. TP14 / TP19 -> otp
    {
        assert.equal((await gw([ok('TP14')]).g.chargeMomo(input)).kind, 'otp')
        const r = await gw([ok('TP19')]).g.chargeMomo(input)
        assert.equal(r.kind, 'otp'); assert.equal(r.status, 'send_otp')
    }
    // 4. TP17 on the first request: repeat it with the Idempotency-Key, exactly 2 calls
    {
        const { f, g } = gw([ok('TP17'), ok('TR099')])
        const r = await g.chargeMomo(input)
        assert.equal(r.kind, 'prompted'); assert.equal(f.calls.length, 2)
        assert.equal(f.calls[1].headers['Idempotency-Key'], 'WAL-ABC123')
        assert.deepEqual(f.calls[1].body, f.calls[0].body)
    }
    // 5. unknown outcomes are never failed and never retried
    {
        for (const code of ['TP18', 'TP11', 'SYS500', 'PY01', 'IS30']) {
            const { f, g } = gw([ok(code)])
            const r = await g.chargeMomo(input)
            assert.equal(r.kind, 'unknown', code); assert.equal(f.calls.length, 1, code)
        }
        assert.equal((await gw(['throw']).g.chargeMomo(input)).kind, 'unknown')
        assert.equal((await gw([{ status: 503, json: {} }]).g.chargeMomo(input)).kind, 'unknown')
        for (const c of ['TP18', 'TP11', 'PY01', 'PY02', 'TR01', 'TR02', 'APY10', 'APY16', 'ASL06', 'IS30', 'SYS500']) assert.ok(MOOLRE_UNKNOWN_CODES.has(c), c)
    }
    // 6. definite failures carry Moolre's message
    {
        for (const code of ['TP13', 'TP05', 'TP02']) {
            const r = await gw([{ status: 400, json: { status: '0', code, message: 'Nope', data: null } }]).g.chargeMomo(input)
            assert.equal(r.kind, 'failed', code); assert.equal(r.displayText, 'Nope')
        }
    }
    // 7. submitOtp
    {
        const a = gw([ok('TP17'), ok('TR099')])
        const r = await a.g.submitOtp({ reference: 'USSD-ABC123', otp: '123456' })
        assert.equal(r.outcome, 'accepted'); assert.equal(r.status, 'pay_offline'); assert.equal(a.f.calls.length, 2)
        assert.equal(a.f.calls[0].body.otpcode, '123456'); assert.equal(a.f.calls[0].headers['Idempotency-Key'], undefined)
        assert.equal(a.f.calls[1].body.otpcode, undefined); assert.equal(a.f.calls[1].headers['Idempotency-Key'], 'USSD-ABC123')
        assert.equal(a.f.calls[0].body.externalref, 'USSD-ABC123'); assert.equal(a.f.calls[0].body.payer, '0241234567')

        assert.equal((await gw([ok('TP15')]).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'rejected')
        assert.equal((await gw([ok('OTP429')]).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'rejected')
        assert.equal((await gw(['throw']).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'unavailable')
        assert.equal((await gw([{ status: 502, json: {} }]).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'unavailable')
        const none = gw([], null)
        assert.equal((await none.g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'unavailable'); assert.equal(none.f.calls.length, 0)
        // TP18 on the second request: the prompt may be out, so the code was accepted and the status poll decides
        assert.equal((await gw([ok('TP17'), ok('TP18')]).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'accepted')
    }
    // 8. checkStatus
    {
        const a = gw([{ json: { status: 1, code: 'SS01', data: { txstatus: 1, amount: '10.5', externalref: 'WAL-ABC123' } } }])
        const s = await a.g.checkStatus('WAL-ABC123')
        assert.equal(s.state, 'success'); assert.equal(s.tx?.amount, 1050); assert.deepEqual(s.tx?.metadata, { shop_id: 's1' })
        assert.equal(a.f.calls[0].url, 'https://api.moolre.com/open/transact/status')
        assert.deepEqual(a.f.calls[0].body, { type: 1, idtype: 1, id: 'WAL-ABC123', accountnumber: '1000000000001' })
        assert.equal(a.f.calls[0].headers['X-API-KEY'], undefined, 'status uses the public key only')

        { const n = await gw([{ json: { status: 1, code: 'SS01', data: { txstatus: 1, amount: '10.5', value: '10.29' } } }]).g.checkStatus('R'); assert.equal(n.tx?.netPesewas, 1029, 'value is what reached us after the fee'); assert.equal(n.tx?.amount, 1050, 'the order is checked against what the payer paid') }
        assert.equal((await gw([{ json: { status: 0, code: 'P02', data: { txstatus: 2, reason: 'LOW_BALANCE' } } }]).g.checkStatus('R')).state, 'failed')
        assert.equal((await gw([{ json: { status: 1, code: 'SS08', data: { txstatus: 0 } } }]).g.checkStatus('R')).state, 'pending')
        assert.equal((await gw([{ json: { status: 1, code: 'TP18', data: { txstatus: 2 } } }]).g.checkStatus('R')).state, 'pending', 'unknown code beats txstatus 2')
        assert.equal((await gw([{ json: { status: 0, code: 'SS07', data: null } }]).g.checkStatus('R')).state, 'pending', 'not found is pending')
        assert.equal((await gw([{ json: { status: 1, code: 'SS01', data: { txstatus: 1 } } }]).g.checkStatus('R')).state, 'pending', 'never credit without an amount')
        assert.equal((await gw([{ json: { status: 1, code: 'SS01', data: { txstatus: 1, amount: '0' } } }]).g.checkStatus('R')).state, 'pending')
        assert.equal((await gw(['throw']).g.checkStatus('R')).state, 'unreachable')
        assert.equal((await gw([{ status: 500, json: {} }]).g.checkStatus('R')).state, 'unreachable')
    }
    // 9. base URL override (sandbox) and no stray hosts
    {
        const f = fakeFetch([ok('TR099')])
        await createMoolreGateway({ fetch: f.fn, user: 'u', pubkey: 'k', account: 'a', baseUrl: 'https://sandbox.moolre.com/', loadContext: async () => null }).chargeMomo(input)
        assert.equal(f.calls[0].url, 'https://sandbox.moolre.com/open/transact/payment')
    }
    // 10. review fixes
    {
        // an unreadable reply is unknown, never failed (the prompt may already be out)
        assert.equal((await gw([{ status: 200, json: null }]).g.chargeMomo(input)).kind, 'unknown')
        // code entry: an unknown first reply is not a wrong code, so the caller gives the attempt back
        assert.equal((await gw([ok('TP18')]).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'unavailable')
        assert.equal((await gw([{ status: 200, json: null }]).g.submitOtp({ reference: 'R-1', otp: '1' })).outcome, 'unavailable')
        // an unreadable status reply is unreachable
        assert.equal((await gw([{ status: 200, json: null }]).g.checkStatus('R')).state, 'unreachable')
        // an answer about a different reference is not trusted
        const other = await gw([{ json: { status: 1, code: 'SS01', data: { txstatus: 1, amount: '10.5', externalref: 'SOMEONE-ELSE' } } }]).g.checkStatus('WAL-ABC123')
        assert.equal(other.state, 'pending'); assert.equal(other.providerStatus, 'reference_mismatch')
        // paid, but our registry row is missing: never a success without the order's own details
        const paid = { json: { status: 1, code: 'SS01', data: { txstatus: 1, amount: '10.5', externalref: 'WAL-ABC123' } } }
        const noRow = await gw([paid], null).g.checkStatus('WAL-ABC123')
        assert.equal(noRow.state, 'pending'); assert.equal(noRow.providerStatus, 'context_missing')
        // paid, and the registry read fails: try again later
        const f = fakeFetch([paid])
        const broken = createMoolreGateway({ fetch: f.fn, user: 'u', pubkey: 'k', account: 'a', loadContext: async () => { throw new Error('db') } })
        assert.equal((await broken.checkStatus('WAL-ABC123')).state, 'unreachable')
    }
    console.log('gateway-moolre: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

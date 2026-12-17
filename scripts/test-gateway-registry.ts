/**
 * Guard test: the gateway selector, the per-reference registry and the charge helpers.
 * Run: npx tsx scripts/test-gateway-registry.ts
 */
import assert from 'node:assert/strict'
import {
    __resetGatewayCache, getFlowGateway, gatewayFor, getGateway, moolreConfigured, startMomoCharge,
    submitMomoOtp, checkReferenceStatus, loadGatewayContext, moolreFeeSummary,
} from '../lib/payments/gateway'
import type { ChargeInput, CollectionGateway, GatewayId } from '../lib/payments/gateway/types'

/** In-memory stand-in for the two tables and the chains the helpers use. */
function fakeDb(opts: { gateway?: string; settingsError?: boolean; refs?: Record<string, { gateway: string; context: any }>; refsReadError?: boolean; refsWriteError?: boolean } = {}) {
    const refs = { ...(opts.refs || {}) }
    const reads = { settings: 0 }
    const db = {
        from(table: string) {
            if (table === 'payment_settings') {
                return { select: () => ({ eq: () => ({ maybeSingle: async () => {
                    reads.settings++
                    return opts.settingsError ? { data: null, error: { message: 'boom' } } : { data: { ussd_gateway: opts.gateway ?? 'paystack' }, error: null }
                } }) }) }
            }
            if (table === 'payment_gateway_refs') {
                return {
                    select: () => ({ eq: (_c: string, ref: string) => ({ maybeSingle: async () => (
                        opts.refsReadError ? { data: null, error: { message: 'boom' } } : { data: refs[ref] ?? null, error: null }
                    ) }) }),
                    update: (patch: any) => ({ eq: async (_c: string, ref: string) => { if (refs[ref]) refs[ref].context = patch.context; return { error: null } } }),
                    upsert: async (row: any) => {
                        if (opts.refsWriteError) return { error: { message: 'boom' } }
                        if (!refs[row.reference]) refs[row.reference] = { gateway: row.gateway, context: row.context }
                        return { error: null }
                    },
                }
            }
            throw new Error('unexpected table ' + table)
        },
    }
    return { db, refs, reads }
}

function fakeAdapter(id: GatewayId) {
    const calls: string[] = []
    const a: CollectionGateway = {
        id,
        chargeMomo: async () => { calls.push('charge'); return { kind: 'prompted', status: 'pay_offline', displayText: id } },
        submitOtp: async () => { calls.push('otp'); return { outcome: 'accepted', status: 'pay_offline', displayText: id } },
        checkStatus: async () => { calls.push('status'); return { state: 'pending', providerStatus: id } },
    }
    return { a, calls }
}

const input: ChargeInput = { reference: 'USSD-ABC123', amountGhs: 12.5, email: 'g@x.co', phone: '0241234567', network: 'MTN', metadata: { shop_id: 's1' } }

async function main() {
    // 1. getCollectionGateway: stored value, 5 s cache, safe default on error
    {
        __resetGatewayCache()
        const f = fakeDb({ gateway: 'moolre' })
        assert.equal(await getFlowGateway('ussd', f.db), 'moolre')
        assert.equal(await getFlowGateway('ussd', f.db), 'moolre')
        assert.equal(f.reads.settings, 1, 'second call must come from the cache')
        __resetGatewayCache()
        assert.equal(await getFlowGateway('ussd', fakeDb({ settingsError: true }).db), 'paystack')
        __resetGatewayCache()
    }
    // 2. gatewayFor: no row = paystack, row wins, DB error throws
    {
        const f = fakeDb({ refs: { 'WAL-M': { gateway: 'moolre', context: {} } } })
        assert.equal(await gatewayFor('WAL-NONE', f.db), 'paystack')
        assert.equal(await gatewayFor('WAL-M', f.db), 'moolre')
        await assert.rejects(() => gatewayFor('WAL-M', fakeDb({ refsReadError: true }).db))
    }
    // 3. startMomoCharge records the gateway BEFORE sending, with context only for Moolre
    {
        __resetGatewayCache()
        const p = fakeAdapter('paystack'); const m = fakeAdapter('moolre')
        const adapters = { paystack: p.a, moolre: m.a }
        const fp = fakeDb({ gateway: 'paystack' })
        const rp = await startMomoCharge(input, { db: fp.db, adapters, flow: 'ussd' })
        assert.equal(rp.gateway, 'paystack'); assert.equal(rp.result.displayText, 'paystack')
        assert.deepEqual(fp.refs['USSD-ABC123'], { gateway: 'paystack', context: {} })

        __resetGatewayCache()
        const fm = fakeDb({ gateway: 'moolre' })
        const rm = await startMomoCharge(input, { db: fm.db, adapters, flow: 'ussd' })
        assert.equal(rm.gateway, 'moolre'); assert.equal(rm.result.displayText, 'moolre')
        assert.deepEqual(fm.refs['USSD-ABC123'], { gateway: 'moolre', context: { phone: '0241234567', network: 'MTN', amountGhs: 12.5, metadata: { shop_id: 's1' } } })
        assert.deepEqual(await loadGatewayContext('USSD-ABC123', fm.db), { phone: '0241234567', network: 'MTN', amountGhs: 12.5, metadata: { shop_id: 's1' } })
    }
    // 4. Moolre active but the registry write fails: failed, and the adapter is never called
    {
        __resetGatewayCache()
        const m = fakeAdapter('moolre')
        const r = await startMomoCharge(input, { db: fakeDb({ gateway: 'moolre', refsWriteError: true }).db, adapters: { moolre: m.a }, flow: 'ussd' })
        assert.equal(r.result.kind, 'failed'); assert.equal(m.calls.length, 0)
    }
    // 5. Paystack active and the registry write fails: still charges (no row already means paystack)
    {
        __resetGatewayCache()
        const p = fakeAdapter('paystack')
        const r = await startMomoCharge(input, { db: fakeDb({ gateway: 'paystack', refsWriteError: true }).db, adapters: { paystack: p.a }, flow: 'ussd' })
        assert.equal(r.result.kind, 'prompted'); assert.deepEqual(p.calls, ['charge'])
    }
    // 6. A payment settles on the gateway it started on, whatever the toggle says now
    {
        __resetGatewayCache()
        const p = fakeAdapter('paystack'); const m = fakeAdapter('moolre')
        const adapters = { paystack: p.a, moolre: m.a }
        const f = fakeDb({ gateway: 'moolre', refs: { 'WAL-OLD': { gateway: 'paystack', context: {} }, 'USSD-NEW': { gateway: 'moolre', context: {} } } })
        assert.equal((await checkReferenceStatus('WAL-OLD', { db: f.db, adapters })).providerStatus, 'paystack')
        assert.equal((await checkReferenceStatus('USSD-NEW', { db: f.db, adapters })).providerStatus, 'moolre')
        assert.equal((await checkReferenceStatus('WAL-NO-ROW', { db: f.db, adapters })).providerStatus, 'paystack')
        assert.equal((await submitMomoOtp('USSD-NEW', '123456', { db: f.db, adapters })).displayText, 'moolre')
        // a registry read error is "unreachable", never failed
        assert.equal((await checkReferenceStatus('USSD-NEW', { db: fakeDb({ refsReadError: true }).db, adapters })).state, 'unreachable')
    }
    // 7. Moolre needs its env: unset throws, set builds an adapter
    {
        for (const k of ['MOOLRE_COLLECT_USER', 'MOOLRE_COLLECT_PUBKEY', 'MOOLRE_COLLECT_ACCOUNT', 'MOOLRE_WALLET_SECRET']) delete process.env[k]
        assert.throws(() => getGateway('moolre'), /Moolre is not configured/)
        assert.equal(moolreConfigured(), false)
        process.env.MOOLRE_COLLECT_USER = 'u'; process.env.MOOLRE_COLLECT_PUBKEY = 'k'; process.env.MOOLRE_COLLECT_ACCOUNT = '1000000000001'
        assert.equal(getGateway('moolre').id, 'moolre')
        assert.equal(moolreConfigured(), false, 'the webhook secret is also required')
        process.env.MOOLRE_WALLET_SECRET = 's'
        assert.equal(moolreConfigured(), true)
        for (const k of ['MOOLRE_COLLECT_USER', 'MOOLRE_COLLECT_PUBKEY', 'MOOLRE_COLLECT_ACCOUNT', 'MOOLRE_WALLET_SECRET']) delete process.env[k]
    }
    // 8. The real Moolre fee is kept per payment (charged vs what reached us) and summarised
    {
        __resetGatewayCache()
        const m: CollectionGateway = { ...fakeAdapter('moolre').a, checkStatus: async (ref) => ({ state: 'success', providerStatus: 'success', tx: { reference: ref, amount: 10000, netPesewas: 9800, status: 'success', metadata: {} } }) }
        const f = fakeDb({ refs: { 'USSD-FEE': { gateway: 'moolre', context: { phone: '0241234567' } } } })
        const s = await checkReferenceStatus('USSD-FEE', { db: f.db, adapters: { moolre: m } })
        assert.equal(s.state, 'success')
        assert.equal(f.refs['USSD-FEE'].context.chargedPesewas, 10000); assert.equal(f.refs['USSD-FEE'].context.netPesewas, 9800)
        assert.equal(f.refs['USSD-FEE'].context.phone, '0241234567', 'existing context is kept')

        const rows = [{ context: { chargedPesewas: 10000, netPesewas: 9800 } }, { context: { chargedPesewas: 10000, netPesewas: 9700 } }, { context: { phone: 'x' } }]
        const sumDb = { from: () => ({ select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: rows }) }) }) }) }) }
        assert.deepEqual(await moolreFeeSummary(sumDb), { samples: 2, averagePercent: 2.5, minPercent: 2, maxPercent: 3 })
        const none = { from: () => ({ select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: [] }) }) }) }) }) }
        assert.equal(await moolreFeeSummary(none), null)
    }
    // 9. review fixes: the gateway on record wins, and a context read error is not "no context"
    {
        __resetGatewayCache()
        const p = fakeAdapter('paystack'); const m = fakeAdapter('moolre')
        const adapters = { paystack: p.a, moolre: m.a }
        // already recorded on paystack, toggle now says moolre: the retry charges on paystack
        const f = fakeDb({ gateway: 'moolre', refs: { 'USSD-RETRY': { gateway: 'paystack', context: {} } } })
        const r = await startMomoCharge({ ...input, reference: 'USSD-RETRY' }, { db: f.db, adapters, flow: 'ussd' })
        assert.equal(r.gateway, 'paystack'); assert.deepEqual(p.calls, ['charge']); assert.equal(m.calls.length, 0)
        // and the reverse
        __resetGatewayCache()
        const p2 = fakeAdapter('paystack'); const m2 = fakeAdapter('moolre')
        const g = fakeDb({ gateway: 'paystack', refs: { 'USSD-RETRY2': { gateway: 'moolre', context: { phone: '0241234567' } } } })
        const r2 = await startMomoCharge({ ...input, reference: 'USSD-RETRY2' }, { db: g.db, adapters: { paystack: p2.a, moolre: m2.a }, flow: 'ussd' })
        assert.equal(r2.gateway, 'moolre'); assert.deepEqual(m2.calls, ['charge']); assert.equal(p2.calls.length, 0)
        await assert.rejects(() => loadGatewayContext('USSD-X', fakeDb({ refsReadError: true }).db), /context lookup failed/)
    }
    console.log('gateway-registry: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

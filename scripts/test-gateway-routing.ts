/**
 * Guard test: which gateway a payment settles on, and the admin switch rules.
 * Run: npx tsx scripts/test-gateway-routing.ts
 */
import assert from 'node:assert/strict'
import { PAYMENT_FLOWS, planGatewaySwitch } from '../lib/payments/gateway/switch'
import { __resetGatewayCache, checkReferenceStatus } from '../lib/payments/gateway'
import type { CollectionGateway, GatewayId } from '../lib/payments/gateway/types'
import { reconcileDecision } from '../lib/ussd/reconcile'

// ── admin switch rules ───────────────────────────────────────────────────────
assert.equal(planGatewaySwitch({ flow: 'ussd', target: 'stripe', confirm: true, moolreConfigured: true }).ok, false)
assert.equal(planGatewaySwitch({ flow: 'ussd', target: undefined, confirm: true, moolreConfigured: true }).ok, false)
const noConfirm = planGatewaySwitch({ flow: 'ussd', target: 'moolre', confirm: 'yes', moolreConfigured: true })
assert.equal(noConfirm.ok, false); if (!noConfirm.ok) assert.equal(noConfirm.status, 400)
const unconfigured = planGatewaySwitch({ flow: 'ussd', target: 'moolre', confirm: true, moolreConfigured: false })
assert.equal(unconfigured.ok, false); if (!unconfigured.ok) { assert.equal(unconfigured.status, 409); assert.match(unconfigured.error, /Moolre is not set up/) }
assert.equal(planGatewaySwitch({ flow: 'ussd', target: 'moolre', confirm: true, moolreConfigured: true }).ok, true)
assert.equal(planGatewaySwitch({ flow: 'ussd', target: 'paystack', confirm: true, moolreConfigured: false }).ok, true, 'switching back to Paystack is always allowed')
assert.equal(planGatewaySwitch({ flow: 'wallet', target: 'moolre', confirm: true, moolreConfigured: true }).ok, false, 'only flows with a switch can be changed')
assert.equal(planGatewaySwitch({ flow: undefined, target: 'moolre', confirm: true, moolreConfigured: true }).ok, false)
assert.deepEqual(PAYMENT_FLOWS.map(f => f.id), ['ussd'])

// ── a payment settles on the gateway it started on, whatever the toggle says now ──
function adapter(id: GatewayId): CollectionGateway {
    return {
        id,
        chargeMomo: async () => ({ kind: 'prompted', status: 'pay_offline', displayText: id }),
        submitOtp: async () => ({ outcome: 'accepted', status: 'pay_offline', displayText: id }),
        checkStatus: async (ref) => (
            id === 'moolre'
                // Moolre says txstatus 2 with an UNKNOWN code: that is pending, never failed.
                ? { state: 'success', providerStatus: 'success', tx: { reference: ref, amount: 1050, status: 'success', metadata: {} } }
                : { state: 'pending', providerStatus: 'paystack' }
        ),
    }
}
function db(refs: Record<string, string>, settings: GatewayId, readError = false) {
    return {
        from(table: string) {
            if (table === 'payment_settings') return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { ussd_gateway: settings }, error: null }) }) }) }
            return { select: () => ({ eq: (_c: string, ref: string) => ({ maybeSingle: async () => (
                readError ? { data: null, error: { message: 'x' } } : { data: refs[ref] ? { gateway: refs[ref] } : null, error: null }
            ) }) }) }
        },
    }
}
async function main() {
    __resetGatewayCache()
    const adapters = { paystack: adapter('paystack'), moolre: adapter('moolre') }
    // Toggle says moolre, but an older Paystack payment (and a payment with no row) still go to Paystack.
    const f = db({ 'USSD-OLD': 'paystack', 'USSD-NEW': 'moolre' }, 'moolre')
    assert.equal((await checkReferenceStatus('USSD-OLD', { db: f, adapters })).providerStatus, 'paystack')
    assert.equal((await checkReferenceStatus('USSD-NONE', { db: f, adapters })).providerStatus, 'paystack')
    assert.equal((await checkReferenceStatus('USSD-NEW', { db: f, adapters })).state, 'success')
    // ...and the reverse: toggle back to paystack, a Moolre payment still goes to Moolre.
    const g = db({ 'USSD-NEW': 'moolre' }, 'paystack')
    assert.equal((await checkReferenceStatus('USSD-NEW', { db: g, adapters })).state, 'success')
    // A registry read error is unreachable, never failed.
    assert.equal((await checkReferenceStatus('USSD-NEW', { db: db({}, 'paystack', true), adapters })).state, 'unreachable')
    // The USSD reconcile sweep: what to do with an open order
    {
        const D = reconcileDecision
        assert.equal(D({ state: 'success', gateway: 'moolre', old: false }), 'settle')
        assert.equal(D({ state: 'failed', gateway: 'moolre', old: false }), 'close')
        assert.equal(D({ state: 'pending', gateway: 'moolre', old: false }), 'leave')
        assert.equal(D({ state: 'pending', gateway: 'moolre', old: true }), 'close')
        // A Moolre lookup failure never closes a row, however old: the payer may have paid
        assert.equal(D({ state: 'unreachable', gateway: 'moolre', old: true }), 'leave')
        assert.equal(D({ state: 'unreachable', gateway: 'moolre', old: false }), 'leave')
        // Paystack answers "not found" for a charge it never created: an old row closes, as before
        assert.equal(D({ state: 'unreachable', gateway: 'paystack', old: true }), 'close')
        assert.equal(D({ state: 'unreachable', gateway: 'paystack', old: false }), 'leave')
    }
    console.log('gateway-routing: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

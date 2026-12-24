/**
 * Guard test: a paid Moolre charge is settled by asking Moolre, with no callback.
 * Run: npx tsx scripts/test-moolre-recovery.ts
 */
import assert from 'node:assert/strict'
import { confirmMoolrePayment, sweepMoolrePayments, MOOLRE_SWEEP_FROM, type RecoveryDeps } from '../lib/payments/moolre-recovery'
import type { GatewayStatus } from '../lib/payments/gateway/types'

const paid = (ref: string): GatewayStatus => ({ state: 'success', tx: { reference: ref, amount: 500, status: 'success', metadata: {} } })

function deps(states: Record<string, GatewayStatus[]>, settleOk = true) {
    const rec = { checked: [] as string[], settled: [] as string[], slept: [] as number[] }
    const d: RecoveryDeps = {
        check: async (ref) => {
            rec.checked.push(ref)
            const list = states[ref] ?? []
            return (list.length > 1 ? list.shift() : list[0]) ?? { state: 'pending' }
        },
        settle: async (ref) => { rec.settled.push(ref); return { ok: settleOk } },
        sleep: async (ms) => { rec.slept.push(ms) },
    }
    return { d, rec }
}

type Row = Record<string, any>
/** Just enough of the Supabase query builder for the sweep. */
function fakeDb(tables: Record<string, Row[]>, failTable?: string) {
    return {
        from(table: string) {
            let rows = [...(tables[table] ?? [])]
            let patch: Row | null = null
            const q: any = {
                select: () => q,
                eq: (c: string, v: unknown) => {
                    rows = rows.filter(r => r[c] === v)
                    if (patch) rows.forEach(r => Object.assign(r, patch))
                    return q
                },
                gte: (c: string, v: string) => { rows = rows.filter(r => r[c] >= v); return q },
                lt: (c: string, v: string) => { rows = rows.filter(r => r[c] < v); return q },
                in: (c: string, v: unknown[]) => { rows = rows.filter(r => v.includes(r[c])); return q },
                or: () => { rows = rows.filter(r => /^(SHOP|SHOPAFA|RC)-/.test(r.reference)); return q },
                order: () => q,
                limit: () => q,
                update: (p: Row) => { patch = p; return q },
                maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
                then: (ok: any) => ok(table === failTable ? { data: null, error: { message: 'down' } } : { data: rows, error: null }),
            }
            return q
        },
    }
}

async function main() {
    // ── the quick check after a prompt ───────────────────────────────────────
    {
        const { d, rec } = deps({ A: [{ state: 'pending' }, paid('A')] })
        assert.equal(await confirmMoolrePayment('A', d), 'settled')
        assert.deepEqual(rec.settled, ['A'])
        assert.equal(rec.checked.length, 2, 'stops once paid')
    }
    {
        const { d, rec } = deps({ A: [{ state: 'failed' }] })
        assert.equal(await confirmMoolrePayment('A', d), 'failed')
        assert.equal(rec.checked.length, 1)
        assert.deepEqual(rec.settled, [], 'a failed charge is never settled')
    }
    {
        const { d, rec } = deps({ A: [{ state: 'unreachable' }] })
        assert.equal(await confirmMoolrePayment('A', d), 'open')
        assert.deepEqual(rec.settled, [])
        assert.ok(rec.slept.reduce((a, b) => a + b, 0) <= 25_000, 'fits inside the function time limit')
    }

    // ── the 15-minute safety net ─────────────────────────────────────────────
    const now = new Date(MOOLRE_SWEEP_FROM).getTime() + 3600_000
    const at = (msAgo: number) => new Date(now - msAgo).toISOString()
    const ref = (reference: string, msAgo = 10 * 60_000, extra: Row = {}) =>
        ({ reference, gateway: 'moolre', created_at: at(msAgo), context: { phone: '0240000000', ...extra } })
    const tables = () => ({
        payment_gateway_refs: [
            ref('SHOP-aaaaaaaa-USSD-paid'),
            ref('SHOP-aaaaaaaa-USSD-failed'),
            ref('SHOP-aaaaaaaa-USSD-waiting'),
            ref('SHOP-aaaaaaaa-USSD-done'),
            ref('SHOP-aaaaaaaa-USSD-closed', 10 * 60_000, { sweepClosed: true }),
            ref('SHOP-aaaaaaaa-USSD-new', 5_000),
            ref('SHOP-aaaaaaaa-USSD-old', 2 * 3600_000), // charged before the sweep existed
            ref('USSD-direct'),
        ],
        shop_orders: [{ paystack_reference: 'SHOP-aaaaaaaa-USSD-done', status: 'completed' }],
    })
    const states = () => ({
        'SHOP-aaaaaaaa-USSD-paid': [paid('SHOP-aaaaaaaa-USSD-paid')],
        'SHOP-aaaaaaaa-USSD-failed': [{ state: 'failed' } as GatewayStatus],
    })
    {
        const t = tables()
        const { d, rec } = deps(states())
        const r = await sweepMoolrePayments(fakeDb(t), d, now)
        assert.deepEqual([...rec.checked].sort(), ['SHOP-aaaaaaaa-USSD-failed', 'SHOP-aaaaaaaa-USSD-paid', 'SHOP-aaaaaaaa-USSD-waiting'])
        assert.deepEqual(rec.settled, ['SHOP-aaaaaaaa-USSD-paid'])
        assert.equal(r.settled, 1)
        assert.equal(r.closed, 1)
        const ctx = (name: string) => t.payment_gateway_refs.find(x => x.reference === name)!.context as Row
        assert.equal(ctx('SHOP-aaaaaaaa-USSD-failed').sweepClosed, true, 'a failed charge is not asked about again')
        assert.ok(ctx('SHOP-aaaaaaaa-USSD-waiting').sweptAt, 'remembered, so others get their turn')
        assert.equal(ctx('SHOP-aaaaaaaa-USSD-waiting').phone, '0240000000', 'the rest of the context is kept')
    }
    {
        // If the order lookup fails we do not know what is finished, so nothing is run.
        const { d, rec } = deps(states())
        const r = await sweepMoolrePayments(fakeDb(tables(), 'shop_orders'), d, now)
        assert.equal(r.lookupErrors, 1)
        assert.deepEqual(rec.settled, [])
    }
    {
        // A payment already flagged for a refund is never delivered by itself: it may be refunded by now.
        const flagged = { ...tables(), security_events: [{ reference: 'SHOP-aaaaaaaa-USSD-paid', event_type: 'shop_paid_unfulfilled' }] }
        const { d, rec } = deps(states())
        await sweepMoolrePayments(fakeDb(flagged), d, now)
        assert.ok(!rec.checked.includes('SHOP-aaaaaaaa-USSD-paid'))
        assert.deepEqual(rec.settled, [])
    }
    {
        const { d, rec } = deps(states())
        await sweepMoolrePayments(fakeDb(tables(), 'security_events'), d, now)
        assert.deepEqual(rec.settled, [], 'unknown refund flags mean nothing is run')
    }
    {
        // One attempt to settle: a second would raise the same refund alert again.
        const { d, rec } = deps({ A: [paid('A')] }, false)
        assert.equal(await confirmMoolrePayment('A', d), 'open')
        assert.equal(rec.settled.length, 1)
    }
    console.log('moolre-recovery: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

/**
 * Read-only: asks Moolre what happened to shop charges that never became orders.
 * It writes nothing to the database and delivers nothing.
 *
 * Run: npx tsx scripts/check-moolre-charges.ts <report.csv>
 * The report holds customer phone numbers, so keep it outside the repository.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { createMoolreGateway } from '../lib/payments/gateway/moolre'

function loadEnv(path: string) {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        const m = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line)
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
}

async function main() {
    const out = process.argv[2]
    if (!out) throw new Error('Give the path for the report, e.g. npx tsx scripts/check-moolre-charges.ts C:\\temp\\report.csv')
    loadEnv('.env.local')
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
    if (url.includes('ubvjtacdmwynqcxuposj')) throw new Error('That is the old production project. Stop.')
    const { MOOLRE_COLLECT_USER: user, MOOLRE_COLLECT_PUBKEY: pubkey, MOOLRE_COLLECT_ACCOUNT: account } = process.env
    if (!user || !pubkey || !account) throw new Error('Moolre keys are missing from .env.local')

    const db = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
    const { data: refs, error } = await db.from('payment_gateway_refs')
        .select('reference, context, created_at').eq('gateway', 'moolre').order('created_at', { ascending: true }).limit(1000)
    if (error) throw new Error(error.message)
    const { data: orders, error: orderError } = await db.from('shop_orders').select('paystack_reference').limit(10000)
    if (orderError) throw new Error(orderError.message)
    const have = new Set((orders ?? []).map((o: any) => o.paystack_reference))

    const contexts = new Map((refs ?? []).map((r: any) => [r.reference, r.context]))
    const gateway = createMoolreGateway({
        fetch, user, pubkey, account, baseUrl: process.env.MOOLRE_BASE_URL,
        loadContext: async (ref) => {
            const c: any = contexts.get(ref)
            return c ? { phone: c.phone, network: c.network, amountGhs: Number(c.amountGhs), metadata: c.metadata || {} } : null
        },
    })

    const todo = (refs ?? []).filter((r: any) => r.reference.startsWith('SHOP-') && !have.has(r.reference))
    const rows = ['reference,created_at,state,provider_status,amount_ghs,payer_phone,shop_slug']
    const totals: Record<string, { count: number; ghs: number }> = {}
    for (const r of todo as any[]) {
        const s = await gateway.checkStatus(r.reference)
        const ghs = s.tx ? Number(s.tx.amount) / 100 : Number(r.context?.amountGhs || 0)
        const key = s.state === 'success' ? 'success' : `${s.state} (${s.providerStatus ?? '-'})`
        totals[key] = { count: (totals[key]?.count ?? 0) + 1, ghs: Math.round(((totals[key]?.ghs ?? 0) + ghs) * 100) / 100 }
        rows.push([r.reference, r.created_at, s.state, s.providerStatus ?? '', ghs.toFixed(2), r.context?.phone ?? '', r.context?.metadata?.slug ?? r.context?.metadata?.shop_slug ?? ''].join(','))
    }
    writeFileSync(out, rows.join('\n'), 'utf8')
    console.log(`Checked ${todo.length} shop charges with no order.`)
    console.table(totals)

    // Control: direct USSD charges that did become orders must read as paid, or these keys are not the live ones.
    const { data: known } = await db.from('ussd_pending_orders').select('payment_reference').eq('status', 'fulfilled').limit(20)
    let checked = 0, paid = 0
    for (const k of (known ?? []) as any[]) {
        if (!contexts.has(k.payment_reference)) continue
        checked++
        if ((await gateway.checkStatus(k.payment_reference)).state === 'success') paid++
    }
    console.log(`Control: ${paid} of ${checked} known delivered sales read as paid.`)
}

main().catch(e => { console.error(e.message || e); process.exit(1) })

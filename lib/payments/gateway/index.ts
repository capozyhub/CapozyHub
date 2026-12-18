import { createServerClient } from '@/lib/supabase'
import type { ChargeInput, ChargeResult, CollectionGateway, GatewayId, GatewayStatus, MomoNetwork, OtpResult, PaymentFlow } from './types'
import { createPaystackGateway } from './paystack'
import { createMoolreGateway } from './moolre'

export type { GatewayId, PaymentFlow, MomoNetwork, ChargeInput, ChargeResult, OtpResult, GatewayStatus, ProviderTx, CollectionGateway } from './types'

type Opts = { db?: any; adapters?: Partial<Record<GatewayId, CollectionGateway>> }

/** The payment_settings column that holds each flow's gateway. */
const FLOW_COLUMN: Record<PaymentFlow, string> = { ussd: 'ussd_gateway' }

const cache: Partial<Record<PaymentFlow, { value: GatewayId; at: number }>> = {}
const CACHE_MS = 5_000
export function __resetGatewayCache() { for (const k of Object.keys(cache) as PaymentFlow[]) delete cache[k] }

/**
 * The gateway that receives NEW payments for a flow. Existing payments settle on the gateway they
 * started on (see gatewayFor). A read error means Paystack, which is what every flow did before.
 */
export async function getFlowGateway(flow: PaymentFlow, db: any = createServerClient()): Promise<GatewayId> {
    const hit = cache[flow]
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
    const column = FLOW_COLUMN[flow]
    const { data, error } = await db.from('payment_settings').select(column).eq('id', true).maybeSingle()
    if (error || !data) {
        console.error(`[Gateway] could not read the ${flow} gateway, using paystack:`, error?.message)
        return 'paystack'
    }
    const value: GatewayId = data[column] === 'moolre' ? 'moolre' : 'paystack'
    cache[flow] = { value, at: Date.now() }
    return value
}

/** The gateway a payment was charged on. No registry row means Paystack (every payment before the registry existed). */
export async function gatewayFor(reference: string, db: any = createServerClient()): Promise<GatewayId> {
    const { data, error } = await db.from('payment_gateway_refs').select('gateway').eq('reference', reference).maybeSingle()
    if (error) throw new Error('gateway lookup failed')
    return data?.gateway === 'moolre' ? 'moolre' : 'paystack'
}

export async function loadGatewayContext(reference: string, db: any = createServerClient()) {
    const { data, error } = await db.from('payment_gateway_refs').select('context').eq('reference', reference).maybeSingle()
    // A read error must not look like "no context": a Moolre payment would settle with empty metadata.
    if (error) throw new Error('gateway context lookup failed')
    const c = data?.context
    if (!c || typeof c.phone !== 'string') return null
    return {
        phone: c.phone as string,
        network: c.network as MomoNetwork,
        amountGhs: Number(c.amountGhs),
        metadata: (c.metadata || {}) as Record<string, any>,
    }
}

export function moolreConfigured(): boolean {
    return !!(
        process.env.MOOLRE_COLLECT_USER && process.env.MOOLRE_COLLECT_PUBKEY &&
        process.env.MOOLRE_COLLECT_ACCOUNT && process.env.MOOLRE_WALLET_SECRET
    )
}

export function getGateway(id: GatewayId, opts: Opts = {}): CollectionGateway {
    const injected = opts.adapters?.[id]
    if (injected) return injected
    if (id === 'paystack') {
        const secret = process.env.PAYSTACK_SECRET_KEY
        if (!secret) throw new Error('Paystack is not configured')
        return createPaystackGateway({ fetch, secret })
    }
    const user = process.env.MOOLRE_COLLECT_USER
    const pubkey = process.env.MOOLRE_COLLECT_PUBKEY
    const account = process.env.MOOLRE_COLLECT_ACCOUNT
    if (!user || !pubkey || !account) throw new Error('Moolre is not configured')
    return createMoolreGateway({
        fetch, user, pubkey, account,
        baseUrl: process.env.MOOLRE_BASE_URL,
        loadContext: (ref) => loadGatewayContext(ref, opts.db),
    })
}

/** Charge a MoMo number on the flow's gateway and record which gateway it was, before anything is sent. */
export async function startMomoCharge(
    input: ChargeInput,
    opts: Opts & { flow: PaymentFlow; gateway?: GatewayId },
): Promise<{ result: ChargeResult; gateway: GatewayId }> {
    const db = opts.db ?? createServerClient()
    // A caller that already priced the sale for one gateway passes it, so a switch flipped in between cannot split them.
    let gateway = opts.gateway ?? await getFlowGateway(opts.flow, db)
    // Moolre needs the payer, amount and metadata later (a code step, status polling, settling a shop order).
    const context = gateway === 'moolre'
        ? { phone: input.phone, network: input.network, amountGhs: input.amountGhs, metadata: input.metadata ?? {} }
        : {}
    // Store before send: a late callback must always find which gateway the payment belongs to.
    const { error } = await db
        .from('payment_gateway_refs')
        .upsert({ reference: input.reference, gateway, context }, { onConflict: 'reference', ignoreDuplicates: true })
    if (error) {
        console.error('[Gateway] could not record gateway for', input.reference, error.message)
        if (gateway === 'moolre') {
            return { gateway, result: { kind: 'failed', status: 'failed', displayText: 'Payments are temporarily unavailable. Please try again.' } }
        }
    } else {
        // This reference may already be recorded (a retried attempt, or the switch flipped in between). The
        // charge must go out on the gateway that is on record, or its status would be asked of the wrong one.
        const { data: stored } = await db.from('payment_gateway_refs').select('gateway').eq('reference', input.reference).maybeSingle()
        if (stored?.gateway && stored.gateway !== gateway) {
            console.error(`[Gateway] ${input.reference} is already recorded on ${stored.gateway}; charging there`)
            gateway = stored.gateway === 'moolre' ? 'moolre' : 'paystack'
        }
    }
    return { gateway, result: await getGateway(gateway, { ...opts, db }).chargeMomo(input) }
}

export async function submitMomoOtp(reference: string, otp: string, opts: Opts = {}): Promise<OtpResult> {
    const db = opts.db ?? createServerClient()
    return getGateway(await gatewayFor(reference, db), { ...opts, db }).submitOtp({ reference, otp })
}

/**
 * Keeps what the payer paid and what reached us after Moolre's fee, so the real fee is visible per
 * payment before any customer fee is decided. Best effort: never blocks or fails a settlement.
 */
async function recordMoolreNet(reference: string, chargedPesewas: number, netPesewas: number, db: any) {
    try {
        const { data } = await db.from('payment_gateway_refs').select('context').eq('reference', reference).maybeSingle()
        if (!data) return
        await db.from('payment_gateway_refs')
            .update({ context: { ...(data.context || {}), chargedPesewas, netPesewas } })
            .eq('reference', reference)
    } catch (e) {
        console.error('[Gateway] could not record the Moolre fee for', reference, e)
    }
}

/** Ask the gateway the payment started on. A failed registry read is "unreachable", never "failed". */
export async function checkReferenceStatus(reference: string, opts: Opts = {}): Promise<GatewayStatus> {
    const db = opts.db ?? createServerClient()
    let id: GatewayId
    try { id = await gatewayFor(reference, db) } catch { return { state: 'unreachable' } }
    let status: GatewayStatus
    try { status = await getGateway(id, { ...opts, db }).checkStatus(reference) } catch { return { state: 'unreachable' } }
    if (id === 'moolre' && status.state === 'success' && status.tx?.netPesewas) {
        await recordMoolreNet(reference, status.tx.amount, status.tx.netPesewas, db)
    }
    return status
}

/** The fee Moolre has actually taken, from recent payments. Null until a Moolre payment has settled. */
export async function moolreFeeSummary(db: any = createServerClient()): Promise<{ samples: number; averagePercent: number; minPercent: number; maxPercent: number } | null> {
    const { data } = await db
        .from('payment_gateway_refs')
        .select('context')
        .eq('gateway', 'moolre')
        .order('created_at', { ascending: false })
        .limit(200)
    const pct: number[] = []
    for (const row of data || []) {
        const c = row.context
        if (c && Number(c.chargedPesewas) > 0 && Number(c.netPesewas) > 0) {
            pct.push((1 - Number(c.netPesewas) / Number(c.chargedPesewas)) * 100)
        }
    }
    if (!pct.length) return null
    const round = (n: number) => Math.round(n * 100) / 100
    return {
        samples: pct.length,
        averagePercent: round(pct.reduce((a, b) => a + b, 0) / pct.length),
        minPercent: round(Math.min(...pct)),
        maxPercent: round(Math.max(...pct)),
    }
}

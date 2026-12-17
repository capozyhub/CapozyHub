import type { ChargeInput, ChargeResult, CollectionGateway, GatewayStatus, MomoNetwork, OtpResult } from './types'

export interface MoolreContext {
    phone: string
    network: MomoNetwork
    amountGhs: number
    metadata: Record<string, any>
}

export interface MoolreDeps {
    fetch: typeof fetch
    user: string
    pubkey: string
    account: string
    /** Default https://api.moolre.com. Sandbox: https://sandbox.moolre.com */
    baseUrl?: string
    loadContext(reference: string): Promise<MoolreContext | null>
}

/** Outcomes Moolre says are unknown. They are pending, never failed, and never retried with a new reference. */
export const MOOLRE_UNKNOWN_CODES: ReadonlySet<string> = new Set([
    'TP11', 'TP18', 'PY01', 'PY02', 'TR01', 'TR02', 'APY10', 'APY16', 'ASL06', 'IS30', 'SYS500',
])

const CHANNEL: Record<MomoNetwork, string> = { MTN: 'MTN', VOD: 'TELECEL', ATL: 'AT' }
const PROMPT_TEXT = 'Approve the payment prompt on your phone.'
const CODE_TEXT = 'Enter the code we just sent you by SMS.'
const UNKNOWN_TEXT = 'We could not confirm your payment request. If you get a prompt on your phone, approve it and it will be credited automatically.'

type Reply = { http: number; json: any } | null
type Charge = { reference: string; phone: string; network: MomoNetwork; amountGhs: number }

export function createMoolreGateway(deps: MoolreDeps): CollectionGateway {
    const base = (deps.baseUrl || 'https://api.moolre.com').replace(/\/$/, '')

    async function post(path: string, body: unknown, extra: Record<string, string> = {}): Promise<Reply> {
        try {
            const res = await deps.fetch(`${base}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-API-USER': deps.user, 'X-API-PUBKEY': deps.pubkey, ...extra },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(25_000),
            })
            return { http: res.status, json: await res.json().catch(() => null) }
        } catch {
            return null
        }
    }

    const payBody = (c: Charge, otp?: string) => ({
        type: 1,
        channel: CHANNEL[c.network],
        currency: 'GHS',
        payer: c.phone,
        amount: c.amountGhs.toFixed(2),
        externalref: c.reference,
        accountnumber: deps.account,
        ...(otp ? { otpcode: otp } : {}),
    })
    const codeOf = (r: Reply) => String(r?.json?.code ?? '')
    // No usable reply (network error, 5xx, a body that is not JSON) or one of Moolre's unknown codes: the prompt may be out.
    const isUnknown = (r: Reply) => !r || r.http >= 500 || !r.json || MOOLRE_UNKNOWN_CODES.has(codeOf(r))

    /** After TP17 (phone verified): repeat the original request, now idempotent on the externalref. */
    const sendPrompt = (c: Charge) => post('/open/transact/payment', payBody(c), { 'Idempotency-Key': c.reference })

    async function interpret(r: Reply, c: Charge, verified: boolean): Promise<ChargeResult> {
        if (isUnknown(r)) return { kind: 'unknown', status: 'unknown', displayText: UNKNOWN_TEXT }
        const code = codeOf(r)
        if (code === 'TR099') return { kind: 'prompted', status: 'pay_offline', displayText: PROMPT_TEXT, providerReference: c.reference }
        if (code === 'TP14' || code === 'TP19') return { kind: 'otp', status: 'send_otp', displayText: CODE_TEXT, providerReference: c.reference }
        if (code === 'TP17' && !verified) return interpret(await sendPrompt(c), c, true)
        return { kind: 'failed', status: 'failed', displayText: String(r?.json?.message || 'The payment could not be started.') }
    }

    return {
        id: 'moolre',

        async chargeMomo(i: ChargeInput): Promise<ChargeResult> {
            const c: Charge = { reference: i.reference, phone: i.phone, network: i.network, amountGhs: i.amountGhs }
            // First request carries no Idempotency-Key: the reply may be TP14, and the code steps must run again.
            return interpret(await post('/open/transact/payment', payBody(c)), c, false)
        },

        async submitOtp({ reference, otp }): Promise<OtpResult> {
            let ctx: MoolreContext | null
            try { ctx = await deps.loadContext(reference) } catch { return { outcome: 'unavailable', status: '', displayText: '' } }
            if (!ctx) return { outcome: 'unavailable', status: '', displayText: '' }
            const c: Charge = { reference, phone: ctx.phone, network: ctx.network, amountGhs: ctx.amountGhs }
            const first = await post('/open/transact/payment', payBody(c, otp))
            // An unknown outcome is not a wrong code: the caller gives the attempt back and asks them to try again.
            if (!first || isUnknown(first)) return { outcome: 'unavailable', status: '', displayText: '' }
            if (codeOf(first) !== 'TP17') {
                if (codeOf(first) === 'TR099') return { outcome: 'accepted', status: 'pay_offline', displayText: PROMPT_TEXT }
                return { outcome: 'rejected', status: '', displayText: String(first.json?.message || '') }
            }
            const second = await sendPrompt(c)
            if (!second || second.http >= 500) return { outcome: 'unavailable', status: '', displayText: '' }
            // An unknown outcome here (TP18, an unreadable reply) may still have sent the prompt: the status poll decides.
            if (codeOf(second) === 'TR099' || isUnknown(second)) {
                return { outcome: 'accepted', status: 'pay_offline', displayText: PROMPT_TEXT }
            }
            return { outcome: 'rejected', status: '', displayText: String(second.json?.message || '') }
        },

        async checkStatus(reference: string): Promise<GatewayStatus> {
            const r = await post('/open/transact/status', { type: 1, idtype: 1, id: reference, accountnumber: deps.account })
            if (!r || r.http >= 500 || !r.json) return { state: 'unreachable' }
            const code = codeOf(r)
            const d = r.json?.data
            const txstatus = typeof d === 'object' && d !== null ? Number(d.txstatus) : NaN
            if (MOOLRE_UNKNOWN_CODES.has(code)) return { state: 'pending', providerStatus: code }
            // The answer must be about the payment we asked for.
            if (typeof d === 'object' && d !== null && typeof d.externalref === 'string' && d.externalref !== reference) {
                return { state: 'pending', providerStatus: 'reference_mismatch' }
            }
            if (txstatus === 1) {
                const amountGhs = Number(d.amount)
                // Never credit without a usable amount: the processors verify it against the order.
                if (!Number.isFinite(amountGhs) || amountGhs <= 0) return { state: 'pending', providerStatus: 'amount_missing' }
                // The order's own details live in our registry row. Without them a shop order cannot be built, so a
                // failed read is "try again later" and a missing row is not a success.
                let ctx: MoolreContext | null
                try { ctx = await deps.loadContext(reference) } catch { return { state: 'unreachable' } }
                if (!ctx) return { state: 'pending', providerStatus: 'context_missing' }
                // `amount` is what the payer paid (this is what the order is checked against). `value` is what
                // reaches us after Moolre's fee, so the difference is the real fee on this payment.
                const netGhs = Number(d.value)
                return {
                    state: 'success',
                    providerStatus: 'success',
                    tx: {
                        reference, amount: Math.round(amountGhs * 100), status: 'success', metadata: ctx.metadata || {},
                        ...(Number.isFinite(netGhs) && netGhs > 0 ? { netPesewas: Math.round(netGhs * 100) } : {}),
                        raw: d,
                    },
                }
            }
            if (txstatus === 2) {
                return { state: 'failed', providerStatus: 'failed', displayText: typeof d.reason === 'string' ? d.reason : undefined }
            }
            return { state: 'pending', providerStatus: code || 'pending' }
        },
    }
}

import type { ChargeInput, ChargeResult, CollectionGateway, GatewayStatus, OtpResult } from './types'
import { fetchPaystackStatus } from './paystack-status'

const TERMINAL = new Set(['failed', 'abandoned', 'reversed'])

export function createPaystackGateway(deps: { fetch: typeof fetch; secret: string }): CollectionGateway {
    const headers = { Authorization: `Bearer ${deps.secret}`, 'Content-Type': 'application/json' }

    return {
        id: 'paystack',

        async chargeMomo(i: ChargeInput): Promise<ChargeResult> {
            let body: any
            try {
                const res = await deps.fetch('https://api.paystack.co/charge', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        email: i.email,
                        amount: Math.round(i.amountGhs * 100),
                        currency: 'GHS',
                        reference: i.reference,
                        mobile_money: { phone: i.phone, provider: i.network },
                        ...(i.metadata ? { metadata: i.metadata } : {}),
                    }),
                    signal: AbortSignal.timeout(25_000),
                })
                body = await res.json()
            } catch {
                // Timeout or network error: the prompt may already have been sent. Callers must NOT close the row.
                return {
                    kind: 'unknown',
                    status: 'unknown',
                    displayText: 'We could not confirm your payment request. If you receive a prompt on your phone, approve it and it will be credited automatically.',
                }
            }
            if (!body?.status || !body.data) {
                return { kind: 'failed', status: 'failed', displayText: 'Failed to initiate charge' }
            }
            const status = String(body.data.status)
            const displayText: string = body.data.display_text || body.data.message || ''
            const providerReference: string = body.data.reference || i.reference
            if (status === 'failed') return { kind: 'failed', status, displayText, providerReference }
            if (status === 'send_otp') return { kind: 'otp', status, displayText, providerReference }
            if (status === 'success') return { kind: 'paid', status, displayText, providerReference }
            return { kind: 'prompted', status, displayText, providerReference }
        },

        async submitOtp({ reference, otp }): Promise<OtpResult> {
            let res: Response
            try {
                res = await deps.fetch('https://api.paystack.co/charge/submit_otp', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ reference, otp }),
                    signal: AbortSignal.timeout(25_000),
                })
            } catch {
                return { outcome: 'unavailable', status: '', displayText: '' }
            }
            if (res.status >= 500) return { outcome: 'unavailable', status: '', displayText: '' }
            const data: any = await res.json().catch(() => null)
            if (!data?.status || !data.data) return { outcome: 'rejected', status: '', displayText: '' }
            return {
                outcome: 'accepted',
                status: String(data.data.status),
                displayText: data.data.display_text || data.data.message || '',
            }
        },

        async checkStatus(reference: string): Promise<GatewayStatus> {
            const s = await fetchPaystackStatus(reference, { fetch: deps.fetch, key: deps.secret })
            if (s.unreachable) return { state: 'unreachable' }
            const ps = s.paystackStatus
            const displayText: string | undefined = s.raw?.display_text || undefined
            if (ps === 'success') {
                return {
                    state: 'success', providerStatus: ps, displayText,
                    tx: { reference, amount: s.raw?.amount, status: ps, metadata: s.raw?.metadata || {}, raw: s.raw },
                }
            }
            if (ps && TERMINAL.has(ps)) return { state: 'failed', providerStatus: ps, displayText }
            return { state: 'pending', providerStatus: ps, displayText }
        },
    }
}

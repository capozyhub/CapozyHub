export type GatewayId = 'paystack' | 'moolre'
/** A payment flow with its own gateway setting. USSD is first; wallet top-up and shop checkout follow. */
export type PaymentFlow = 'ussd'
/** Capozy's internal MoMo provider codes (Paystack's). */
export type MomoNetwork = 'MTN' | 'VOD' | 'ATL'

export interface ChargeInput {
    reference: string
    /** The total the payer is charged, in cedis. */
    amountGhs: number
    email: string
    /** Local format, 0XXXXXXXXX. */
    phone: string
    network: MomoNetwork
    metadata?: Record<string, unknown>
}

export interface ChargeResult {
    /**
     * prompted: the payer must approve on their phone. otp: a first-time payer must type an SMS code.
     * paid: settled at once. unknown: timeout, the prompt may be out, leave the row pending.
     * failed: definite, nothing was sent, safe to close the row.
     */
    kind: 'prompted' | 'otp' | 'paid' | 'unknown' | 'failed'
    /** UI-compatible status: Paystack's raw status, or 'pay_offline' | 'send_otp' | 'success' | 'failed' for Moolre. */
    status: string
    displayText: string
    providerReference?: string
}

export interface OtpResult {
    outcome: 'accepted' | 'rejected' | 'unavailable'
    status: string
    displayText: string
}

/** The shape the settlement processors already take (Paystack's): amount in pesewas. */
export interface ProviderTx {
    reference: string
    amount: number
    status: string
    metadata: Record<string, any>
    /** What reached us after the gateway's own fee, in pesewas, when the gateway reports it (Moolre's `value`). */
    netPesewas?: number
    raw?: unknown
}

export interface GatewayStatus {
    state: 'success' | 'failed' | 'pending' | 'unreachable'
    providerStatus?: string
    displayText?: string
    /** Present when state === 'success'. */
    tx?: ProviderTx
}

export interface CollectionGateway {
    id: GatewayId
    chargeMomo(input: ChargeInput): Promise<ChargeResult>
    submitOtp(input: { reference: string; otp: string }): Promise<OtpResult>
    checkStatus(reference: string): Promise<GatewayStatus>
}

/**
 * Uzo's side of USSD: request shape, reply shape and the check on who is calling.
 * Changing gateway means changing this file and the route, not the menus.
 *
 * Request:  { ussdString, msisdn, ussdServiceOp, sessionID, network, code, country }
 * Reply:    { message, ussdServiceOp }   2 = continue, 17 = end
 * Request ops: 1 = new dial, 18 = key press, 29 and above = the session ended.
 */
import { createHash, timingSafeEqual } from 'crypto'
import { validateGhanaianPhone } from '@/lib/phone-validation'

export interface UzoRequest {
    kind: 'start' | 'input' | 'end'
    sessionId: string
    /** Canonical 0XXXXXXXXX. */
    msisdn: string
    input: string
    network: string | null
    /** Whatever was dialled after the base code: *426*153*AB12# gives "AB12". */
    shopCode?: string
}

export function parseUzoRequest(body: unknown): UzoRequest | null {
    if (!body || typeof body !== 'object') return null
    const b = body as Record<string, unknown>
    const sessionId = String(b.sessionID ?? '')
    const phone = validateGhanaianPhone(String(b.msisdn ?? ''))
    const op = Number(b.ussdServiceOp)
    if (!/^[\w-]{1,100}$/.test(sessionId) || !phone.isValid) return null

    const kind = op === 1 ? 'start' : op === 18 ? 'input' : op >= 29 ? 'end' : null
    if (!kind) return null

    const input = String(b.ussdString ?? '').slice(0, 182)
    let shopCode: string | undefined
    if (kind === 'start') {
        const base = String(b.code ?? '').replace(/#$/, '')
        const dialled = input.replace(/#$/, '')
        if (base && dialled.startsWith(`${base}*`)) shopCode = dialled.slice(base.length + 1).slice(0, 20)
    }

    return {
        kind,
        sessionId,
        msisdn: phone.normalizedNumber,
        input,
        network: typeof b.network === 'string' ? b.network.slice(0, 10) : null,
        shopCode,
    }
}

/** A USSD screen holds 182 characters. */
export function uzoReply(message: string, end: boolean) {
    return { message: message.length > 182 ? `${message.slice(0, 179)}...` : message, ussdServiceOp: end ? 17 : 2 }
}

/**
 * Uzo publishes no request signature, so the application URL carries a secret. Fails closed
 * when USSD_CALLBACK_SECRET is unset or short.
 */
export function isValidUssdSecret(given: string, expected = process.env.USSD_CALLBACK_SECRET): boolean {
    if (!expected || expected.length < 24) return false
    const digest = (v: string) => createHash('sha256').update(v).digest()
    return timingSafeEqual(digest(given), digest(expected))
}

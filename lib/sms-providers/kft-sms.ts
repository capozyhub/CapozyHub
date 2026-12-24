/**
 * SMS transport: the KiNG FLEXY GH SMS API (POST {base}/sms/send).
 *
 * Capozy sends through the owner's SMS account there. Credits are bought on that platform, so a
 * 402 means "top up SMS credits", not a Capozy wallet problem.
 *
 * Env:
 *   SMS_API_KEY        SMS-type key (kf_sms_live_...). Required; without it SMS stays "not configured".
 *   SMS_API_BASE_URL   Optional. Defaults to https://api.kingflexygh.com/api/v2
 *   SMS_SENDER_ID      Optional default sender (must be an approved or pool sender there).
 *
 * The key goes in the Authorization header as-is (no "Bearer"). Never log it or a message body.
 */
import type { SMSOptions, SMSResult } from '@/lib/sms-service'

const DEFAULT_BASE_URL = 'https://api.kingflexygh.com/api/v2'
const TIMEOUT_MS = 15_000

export function hasSmsApiKey(): boolean {
    return !!process.env.SMS_API_KEY?.trim()
}

function friendlyError(status: number, apiMessage?: string): string {
    if (status === 402) return 'SMS credits are used up. Top up SMS credits on the SMS provider account.'
    if (status === 401) return 'SMS API key was rejected.'
    if (status === 403) return 'SMS API key is the wrong type, not active, or the SMS account is suspended.'
    if (status === 429) return 'SMS rate limit reached. Try again shortly.'
    return apiMessage || `SMS provider error (${status})`
}

/** One authenticated call. Never throws; `error` is safe to show an admin. */
async function call(path: string, init: RequestInit = {}): Promise<{ ok: boolean; data?: any; error?: string }> {
    const apiKey = process.env.SMS_API_KEY?.trim()
    if (!apiKey) return { ok: false, error: 'SMS is not configured' }

    const base = (process.env.SMS_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
        const res = await fetch(`${base}${path}`, {
            ...init,
            headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            cache: 'no-store',
        })

        let json: any = null
        try { json = await res.json() } catch { /* non-JSON error page */ }

        if (!res.ok || json?.success === false) {
            const apiMessage = typeof json?.error === 'string' ? json.error : json?.error?.message ?? json?.message
            return { ok: false, error: friendlyError(res.status, apiMessage) }
        }
        return { ok: true, data: json?.data ?? {} }
    } catch (e: any) {
        return { ok: false, error: e?.name === 'AbortError' ? 'SMS provider timed out' : 'SMS provider unreachable' }
    } finally {
        clearTimeout(timer)
    }
}

function sendBody(recipients: string[], message: string, sender?: string, reference?: string): string {
    const from = (sender || process.env.SMS_SENDER_ID || '').trim()
    return JSON.stringify({
        message,
        recipients,
        ...(from ? { sender: from } : {}),
        ...(reference ? { reference } : {}),
    })
}

export async function sendManyViaKftSms(
    recipients: string[],
    message: string,
    sender?: string,
    reference?: string,
): Promise<{ sent: number; campaignId?: string; error?: string }> {
    const res = await call('/sms/send', { method: 'POST', body: sendBody(recipients, message, sender, reference) })
    if (!res.ok) return { sent: 0, error: res.error }

    const { campaignId, sent, failed } = res.data
    // Small sends dispatch immediately and report sent/failed. A queued send has no counts yet
    // and is accepted for delivery.
    const count = typeof sent === 'number' ? sent : recipients.length - (typeof failed === 'number' ? failed : 0)
    return count > 0
        ? { sent: count, campaignId }
        : { sent: 0, campaignId, error: 'SMS provider could not send this message' }
}

export async function sendViaKftSms(options: SMSOptions): Promise<SMSResult> {
    const res = await sendManyViaKftSms([options.recipient], options.message, options.sender, options.reference)
    const provider = hasSmsApiKey() ? 'kft-sms' : 'none'
    return res.sent > 0
        ? { success: true, messageId: res.campaignId, batchId: res.campaignId, provider }
        : { success: false, error: res.error, provider }
}

export async function getSmsBalance(): Promise<{ credits: number | null; error?: string }> {
    const res = await call('/sms/balance')
    return res.ok && typeof res.data?.credits === 'number'
        ? { credits: res.data.credits }
        : { credits: null, error: res.error ?? 'Balance not available' }
}

/** Delivery rollup for one send, e.g. { delivered: 2, failed: 1 }. */
export async function getSmsDelivery(campaignId: string): Promise<{ delivery?: Record<string, number>; error?: string }> {
    const res = await call(`/sms/messages/${encodeURIComponent(campaignId)}`)
    return res.ok ? { delivery: res.data?.delivery ?? {} } : { error: res.error }
}

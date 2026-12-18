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

export async function sendViaKftSms(options: SMSOptions): Promise<SMSResult> {
    const apiKey = process.env.SMS_API_KEY?.trim()
    if (!apiKey) return { success: false, error: 'SMS is not configured', provider: 'none' }

    const base = (process.env.SMS_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const sender = (options.sender || process.env.SMS_SENDER_ID || '').trim()

    const body: Record<string, unknown> = {
        message: options.message,
        recipients: [options.recipient],
    }
    if (sender) body.sender = sender

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
        const res = await fetch(`${base}/sms/send`, {
            method: 'POST',
            headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: ctrl.signal,
        })

        let json: any = null
        try { json = await res.json() } catch { /* non-JSON error page */ }

        if (!res.ok || json?.success === false) {
            const apiMessage = typeof json?.error === 'string' ? json.error : json?.error?.message ?? json?.message
            return { success: false, error: friendlyError(res.status, apiMessage), provider: 'kft-sms' }
        }

        const data = json?.data ?? {}
        // Small sends dispatch immediately and report sent/failed. A queued send has no counts yet
        // and is accepted for delivery.
        if (typeof data.failed === 'number' && data.failed > 0 && !(data.sent > 0)) {
            return { success: false, error: 'SMS provider could not send this message', provider: 'kft-sms' }
        }
        return { success: true, messageId: data.campaignId, batchId: data.campaignId, provider: 'kft-sms' }
    } catch (e: any) {
        const msg = e?.name === 'AbortError' ? 'SMS provider timed out' : 'SMS provider unreachable'
        return { success: false, error: msg, provider: 'kft-sms' }
    } finally {
        clearTimeout(timer)
    }
}

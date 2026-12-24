/**
 * Records what was sent or failed in sms_send_log. Server only.
 * The message text is never stored: it can carry voucher PINs or temporary passwords.
 */
import { createServerClient } from '@/lib/supabase'

export interface SmsLogEntry {
    recipient: string
    category?: string
    reference?: string
    length: number
    success: boolean
    error?: string
    providerId?: string
}

export async function logSms(entries: SmsLogEntry[]): Promise<void> {
    if (!entries.length) return
    try {
        const { error } = await (createServerClient() as any).from('sms_send_log').insert(entries.map(e => ({
            recipient: e.recipient,
            category: e.category ?? 'other',
            reference: e.reference ?? null,
            message_length: e.length,
            status: e.success ? 'sent' : 'failed',
            error: e.error?.slice(0, 300) ?? null,
            provider_id: e.providerId ?? null,
        }))).abortSignal(AbortSignal.timeout(3000))
        if (error) console.error('[SmsLog] insert failed:', error.message)
    } catch (e: any) {
        console.error('[SmsLog] insert failed:', e?.message)
    }
}

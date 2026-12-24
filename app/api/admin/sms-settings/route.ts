import { NextRequest, NextResponse } from 'next/server'
import { validateAdminAccess } from '@/lib/auth-utils'
import { createServerClient } from '@/lib/supabase'
import { getSmsBalance, getSmsDelivery, hasSmsApiKey } from '@/lib/sms-providers/kft-sms'
import { SMS_ORDER_KEYS, SMS_SETTINGS_KEY, SMS_TEMPLATE_MAX, parseSmsSettings, unknownPlaceholders } from '@/lib/sms-settings'

export const dynamic = 'force-dynamic'

// Admin only (sub-admins get 403): these switches spend SMS credits.

/** GET: settings, credit balance and the latest sends. `?delivery=<id>` returns one send's delivery counts. */
export async function GET(request: NextRequest) {
    const auth = await validateAdminAccess(false, request)
    if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })

    const campaignId = request.nextUrl.searchParams.get('delivery')
    if (campaignId) {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(campaignId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })
        const res = await getSmsDelivery(campaignId)
        return res.error
            ? NextResponse.json({ error: res.error }, { status: 502 })
            : NextResponse.json({ delivery: res.delivery })
    }

    const db = createServerClient() as any
    const [{ data: row, error }, { data: log }, balance] = await Promise.all([
        db.from('admin_settings').select('value').eq('key', SMS_SETTINGS_KEY).maybeSingle(),
        db.from('sms_send_log')
            .select('id, created_at, recipient, category, reference, status, error, provider_id')
            .order('created_at', { ascending: false }).limit(50),
        getSmsBalance(),
    ])
    if (error) return NextResponse.json({ error: 'Could not load SMS settings' }, { status: 500 })

    return NextResponse.json({
        settings: parseSmsSettings(row?.value),
        configured: hasSmsApiKey(),
        credits: balance.credits,
        balanceError: balance.error,
        log: log || [],
    })
}

export async function PUT(request: NextRequest) {
    const auth = await validateAdminAccess(false, request)
    if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status })
    // The signed-in admin's RLS client, so the settings audit records who changed it.
    const supabase = auth.supabase
    if (!supabase) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    let body: any
    try { body = await request.json() } catch {
        return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }

    for (const key of SMS_ORDER_KEYS) {
        const template = body?.templates?.[key]
        if (typeof template !== 'string' || !template.trim()) {
            return NextResponse.json({ error: `Write a message for ${key.replace('_', ' ')}` }, { status: 400 })
        }
        if (template.trim().length > SMS_TEMPLATE_MAX) {
            return NextResponse.json({ error: `Keep the ${key.replace('_', ' ')} message under ${SMS_TEMPLATE_MAX} characters` }, { status: 400 })
        }
        const unknown = unknownPlaceholders(key, template)
        if (unknown.length) {
            return NextResponse.json({ error: `{${unknown[0]}} cannot be used in the ${key.replace('_', ' ')} message` }, { status: 400 })
        }
    }

    const settings = parseSmsSettings(body)
    const { error } = await (supabase.from('admin_settings') as any)
        .upsert({ key: SMS_SETTINGS_KEY, value: settings }, { onConflict: 'key' })
    if (error) {
        console.error('[SmsSettings] save failed:', error.message)
        return NextResponse.json({ error: 'Could not save SMS settings' }, { status: 500 })
    }
    return NextResponse.json({ success: true, settings })
}

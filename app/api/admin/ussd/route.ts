import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { validateAdminAccess } from '@/lib/auth-utils'
import { createServerClient } from '@/lib/supabase'

/** Admin-only USSD controls: switches, fees, which packages are sold, and payments to chase. */
const SETTING_KEYS = ['ussd_enabled', 'ussd_storefront_mode', 'ussd_fee_percent', 'ussd_shop_activation_fee'] as const

const patchSchema = z.union([
    z.object({
        settings: z.object({
            ussd_enabled: z.boolean().optional(),
            ussd_storefront_mode: z.boolean().optional(),
            ussd_fee_percent: z.number().min(0).max(10).optional(),
            ussd_shop_activation_fee: z.number().min(0).max(10000).optional(),
        }).strict(),
    }).strict(),
    z.object({
        package: z.object({
            id: z.string().uuid(),
            ussd_enabled: z.boolean(),
            ussd_price: z.number().positive().max(100000).nullable(),
        }).strict(),
    }).strict(),
])

export async function GET() {
    const access = await validateAdminAccess(false)
    if (access.error) return NextResponse.json({ error: access.error }, { status: access.status })

    const db = createServerClient() as any
    const [settings, packages, payments] = await Promise.all([
        db.from('admin_settings').select('key, value').in('key', SETTING_KEYS),
        db.from('data_packages').select('id, network, size, price, cost_price, ussd_price, ussd_enabled, is_available').order('network').order('sort_order'),
        db.from('ussd_pending_orders').select('payment_reference, mobile, price, status, created_at').not('payment_reference', 'is', null).order('created_at', { ascending: false }).limit(30),
    ])
    if (settings.error || packages.error || payments.error) {
        return NextResponse.json({ error: 'Could not load USSD settings' }, { status: 500 })
    }

    return NextResponse.json({
        settings: Object.fromEntries((settings.data ?? []).map((r: any) => [r.key, String(r.value)])),
        packages: packages.data,
        payments: payments.data,
        // Whether the secret is in place. Never the secret itself.
        secretConfigured: (process.env.USSD_CALLBACK_SECRET?.length ?? 0) >= 24,
    })
}

export async function PATCH(request: NextRequest) {
    const access = await validateAdminAccess(false)
    if (access.error) return NextResponse.json({ error: access.error }, { status: access.status })

    const parsed = patchSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Check the values and try again' }, { status: 400 })

    const db = createServerClient() as any
    if ('settings' in parsed.data) {
        const rows = Object.entries(parsed.data.settings).map(([key, value]) => ({ key, value: String(value), updated_at: new Date().toISOString() }))
        if (rows.length === 0) return NextResponse.json({ error: 'Nothing to save' }, { status: 400 })
        const { error } = await db.from('admin_settings').upsert(rows, { onConflict: 'key' })
        if (error) return NextResponse.json({ error: 'Could not save' }, { status: 500 })
    } else {
        const { id, ...changes } = parsed.data.package
        const { error } = await db.from('data_packages').update({ ...changes, updated_at: new Date().toISOString() }).eq('id', id)
        if (error) return NextResponse.json({ error: 'Could not save the package' }, { status: 500 })
    }
    return NextResponse.json({ success: true })
}

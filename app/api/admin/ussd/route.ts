import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { validateAdminAccess } from '@/lib/auth-utils'
import { createServerClient } from '@/lib/supabase'
import { readUssdFeePercent } from '@/lib/shop-checkout'
import { menuLabelsProblem } from '@/lib/ussd/labels'
import {
    DEFAULT_NETWORK_LABELS, DEFAULT_PRODUCT_LABELS, MENU_NETWORKS, NETWORK_MAX, PRODUCT_NETWORKS, PRODUCTS, PRODUCT_MAX, SHARED,
    cleanName, nameProblem, parseHidden, rowsToMenuLabels, serializeHidden,
} from '@/lib/ussd/menu-labels'

/** Admin-only USSD controls: switches, fees, menu names, and payments to chase. Which packages are sold follows the Packages page. */
const SETTING_KEYS = ['ussd_enabled', 'ussd_storefront_mode', 'ussd_fee_percent', 'ussd_shop_activation_fee', 'ussd_share_network_names', 'ussd_hidden_products_normal', 'ussd_hidden_products_shop'] as const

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
        menuNames: z.object({
            share: z.boolean(),
            // Products switched off, for callers on the general menu and for callers on a shop's menu.
            hidden: z.object({ normal: z.array(z.enum(PRODUCTS)).max(4), shop: z.array(z.enum(PRODUCTS)).max(4) }).strict(),
            // Every name the admin set. A missing or empty one means the default.
            rows: z.array(z.object({ scope: z.string().max(10), network: z.string().max(12), label: z.string().max(60) }).strict()).max(40),
        }).strict(),
    }).strict(),
])

export async function GET() {
    const access = await validateAdminAccess(false)
    if (access.error) return NextResponse.json({ error: access.error }, { status: access.status })

    const db = createServerClient() as any
    const [settings, payments, labelRows] = await Promise.all([
        db.from('admin_settings').select('key, value').in('key', SETTING_KEYS),
        db.from('ussd_pending_orders').select('payment_reference, mobile, price, status, created_at').not('payment_reference', 'is', null).order('created_at', { ascending: false }).limit(30),
        db.from('ussd_menu_labels').select('scope, network, label'),
    ])
    if (settings.error || payments.error || labelRows.error) {
        return NextResponse.json({ error: 'Could not load USSD settings' }, { status: 500 })
    }

    const savedSettings: Record<string, string> = Object.fromEntries((settings.data ?? []).map((r: any) => [r.key, String(r.value)]))
    // Never saved: show the fee that is really being charged (the shop payment fee), not a blank.
    if (savedSettings.ussd_fee_percent === undefined) savedSettings.ussd_fee_percent = String(await readUssdFeePercent(db))

    return NextResponse.json({
        settings: savedSettings,
        payments: payments.data,
        menuNames: {
            share: String((settings.data ?? []).find((r: any) => r.key === 'ussd_share_network_names')?.value) !== 'false',
            hidden: {
                normal: parseHidden((settings.data ?? []).find((r: any) => r.key === 'ussd_hidden_products_normal')?.value),
                shop: parseHidden((settings.data ?? []).find((r: any) => r.key === 'ussd_hidden_products_shop')?.value),
            },
            rows: labelRows.data ?? [],
            defaults: { products: DEFAULT_PRODUCT_LABELS, networks: DEFAULT_NETWORK_LABELS },
            limits: { product: PRODUCT_MAX, network: NETWORK_MAX },
        },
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
    if ('menuNames' in parsed.data) {
        const checked = checkMenuNames(parsed.data.menuNames)
        if ('error' in checked) return NextResponse.json({ error: checked.error }, { status: 400 })
        const { error: rowsError } = await db.rpc('replace_ussd_menu_labels', { p_rows: checked.rows })
        if (rowsError) return NextResponse.json({ error: 'Could not save the names' }, { status: 500 })
        const now = new Date().toISOString()
        const { error } = await db.from('admin_settings').upsert([
            { key: 'ussd_share_network_names', value: String(parsed.data.menuNames.share), updated_at: now },
            { key: 'ussd_hidden_products_normal', value: serializeHidden(parsed.data.menuNames.hidden.normal), updated_at: now },
            { key: 'ussd_hidden_products_shop', value: serializeHidden(parsed.data.menuNames.hidden.shop), updated_at: now },
        ], { onConflict: 'key' })
        if (error) return NextResponse.json({ error: 'Names saved, but the sharing and visibility switches were not' }, { status: 500 })
    } else {
        const rows = Object.entries(parsed.data.settings).map(([key, value]) => ({ key, value: String(value), updated_at: new Date().toISOString() }))
        if (rows.length === 0) return NextResponse.json({ error: 'Nothing to save' }, { status: 400 })
        const { error } = await db.from('admin_settings').upsert(rows, { onConflict: 'key' })
        if (error) return NextResponse.json({ error: 'Could not save' }, { status: 500 })
    }
    return NextResponse.json({ success: true })
}

/**
 * Validates every name, then the whole menu: a set that would overflow a screen or repeat a
 * name is refused as a whole, so the live menu never changes to something broken.
 */
function checkMenuNames(input: { share: boolean; rows: Array<{ scope: string; network: string; label: string }> }):
    { rows: Array<{ scope: string; network: string; label: string }> } | { error: string } {
    const seen = new Set<string>()
    const rows: Array<{ scope: string; network: string; label: string }> = []
    for (const row of input.rows) {
        const label = cleanName(row.label)
        if (!label) continue // empty means "use the default"
        const isProduct = row.network === ''
        const validScope = isProduct ? (PRODUCTS as readonly string[]).includes(row.scope) : row.scope === SHARED || (PRODUCTS as readonly string[]).includes(row.scope)
        const networksHere = row.scope === SHARED ? MENU_NETWORKS : PRODUCT_NETWORKS[row.scope as keyof typeof PRODUCT_NETWORKS] ?? []
        if (!validScope || (!isProduct && !networksHere.includes(row.network))) return { error: 'Unknown menu entry' }
        const key = `${row.scope}|${row.network}`
        if (seen.has(key)) return { error: 'The same entry was sent twice' }
        seen.add(key)
        const problem = nameProblem(label, isProduct ? PRODUCT_MAX : NETWORK_MAX)
        if (problem) return { error: `"${label}": ${problem}` }
        rows.push({ scope: row.scope, network: row.network, label })
    }
    const overflow = menuLabelsProblem(rowsToMenuLabels(input.share, rows))
    return overflow ? { error: overflow } : { rows }
}
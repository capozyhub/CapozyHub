import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { validateAdminAccess } from '@/lib/auth-utils'
import { createServerClient } from '@/lib/supabase'
import { logAdminAction } from '@/lib/admin-audit'
import { limitDistributed } from '@/lib/distributed-rate-limit'
import { generateShopCode, normalizeShopCode } from '@/lib/ussd/codes'

/**
 * Admin-only: the shops that have a USSD code, what they paid to get it, what they have sold on
 * USSD, and the controls to change, rotate, switch off and switch back on a code.
 * Service role (the code columns are locked against browser writes); every action is admin-gated
 * and written to the audit log.
 */

const DAY = 24 * 60 * 60 * 1000
const SHOP_LIMIT = 500
const ACTIVATION_LIMIT = 5000

const actionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('change'), shopId: z.string().uuid(), code: z.string().max(12) }).strict(),
    z.object({ action: z.literal('rotate'), shopId: z.string().uuid() }).strict(),
    z.object({ action: z.literal('disable'), shopId: z.string().uuid() }).strict(),
    z.object({ action: z.literal('enable'), shopId: z.string().uuid() }).strict(),
])

const ownerName = (o: any) => [o?.first_name, o?.last_name].filter(Boolean).join(' ').trim() || o?.email || 'Unknown owner'

export async function GET() {
    const access = await validateAdminAccess(false)
    if (access.error) return NextResponse.json({ error: access.error }, { status: access.status })

    const db = createServerClient() as any
    const [shops, activations, sales, fee] = await Promise.all([
        db.from('shop_profiles')
            .select('id, shop_name, shop_slug, owner_id, ussd_code, ussd_active, ussd_activated_at, approval_status, is_active, owner:users!shop_profiles_owner_id_fkey(first_name, last_name, email)')
            .not('ussd_code', 'is', null)
            .order('ussd_activated_at', { ascending: false, nullsFirst: false })
            .limit(SHOP_LIMIT),
        db.from('ussd_activations').select('shop_id, fee, paid_from, created_at').order('created_at', { ascending: false }).limit(ACTIVATION_LIMIT),
        db.rpc('admin_ussd_shop_sales'),
        db.from('admin_settings').select('value').eq('key', 'ussd_shop_activation_fee').maybeSingle(),
    ])
    if (shops.error || activations.error || sales.error) {
        console.error('[admin/ussd/shops] load failed:', shops.error?.message, activations.error?.message, sales.error?.message)
        return NextResponse.json({ error: 'Could not load the USSD shops' }, { status: 500 })
    }

    const paidBy = new Map<string, { fee: number; paid_from: string; created_at: string }>(
        (activations.data ?? []).map((a: any) => [a.shop_id, { fee: Number(a.fee), paid_from: a.paid_from, created_at: a.created_at }]),
    )
    const soldBy = new Map<string, any>((sales.data ?? []).map((s: any) => [s.shop_id, s]))
    const nameOf = new Map<string, string>((shops.data ?? []).map((s: any) => [s.id, String(s.shop_name)]))

    const since = Date.now() - 30 * DAY
    let total = 0, wallet = 0, profit = 0, recentTotal = 0, recentCount = 0, free = 0
    for (const a of activations.data ?? []) {
        const amount = Number(a.fee)
        total += amount
        if (a.paid_from === 'wallet') wallet += amount; else profit += amount
        if (amount === 0) free++
        if (new Date(a.created_at).getTime() >= since) { recentTotal += amount; recentCount++ }
    }

    const parsedFee = parseFloat(String(fee.data?.value ?? '50'))
    return NextResponse.json({
        // Lists and totals are built from the newest rows only. Say so rather than show a low total quietly.
        truncated: (shops.data ?? []).length >= SHOP_LIMIT || (activations.data ?? []).length >= ACTIVATION_LIMIT,
        activationFee: Number.isFinite(parsedFee) ? parsedFee : 50,
        activations: {
            count: (activations.data ?? []).length,
            free,
            total: Math.round(total * 100) / 100,
            fromWallet: Math.round(wallet * 100) / 100,
            fromProfit: Math.round(profit * 100) / 100,
            last30Days: { count: recentCount, total: Math.round(recentTotal * 100) / 100 },
            recent: (activations.data ?? []).slice(0, 25).map((a: any) => ({
                shopName: nameOf.get(a.shop_id) ?? 'Removed shop', fee: Number(a.fee), paidFrom: a.paid_from, at: a.created_at,
            })),
        },
        shops: (shops.data ?? []).map((s: any) => {
            const sold = soldBy.get(s.id)
            const paid = paidBy.get(s.id)
            return {
                id: s.id, name: s.shop_name, slug: s.shop_slug, owner: ownerName(s.owner),
                code: s.ussd_code, active: s.ussd_active === true, activatedAt: s.ussd_activated_at,
                // A shop that is not approved cannot sell, whatever its code says.
                approved: s.approval_status === 'approved' && s.is_active === true,
                paid: paid ? { fee: paid.fee, from: paid.paid_from } : null,
                orders: Number(sold?.orders ?? 0), sales: Number(sold?.sales ?? 0), lastSaleAt: sold?.last_sale_at ?? null,
            }
        }),
    })
}

export async function POST(request: NextRequest) {
    const access = await validateAdminAccess(false)
    if (access.error) return NextResponse.json({ error: access.error }, { status: access.status })
    if (!(await limitDistributed('ussd-admin-shop-manage', access.user!.id, 40, 600)).allowed) {
        return NextResponse.json({ error: 'Too many changes. Wait a few minutes.' }, { status: 429 })
    }

    const parsed = actionSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return NextResponse.json({ error: 'Check the values and try again' }, { status: 400 })
    const input = parsed.data

    const db = createServerClient() as any
    const { data: shop, error: loadError } = await db
        .from('shop_profiles')
        .select('id, owner_id, shop_name, ussd_code, ussd_active')
        .eq('id', input.shopId)
        .maybeSingle()
    if (loadError) return NextResponse.json({ error: 'Could not load the shop' }, { status: 500 })
    // Only a shop that already has a code is managed here. Activation (and its fee) is the owner's.
    if (!shop || !shop.ussd_code) return NextResponse.json({ error: 'This shop has no USSD code' }, { status: 404 })

    const log = (action: Parameters<typeof logAdminAction>[1]['action'], oldValue: unknown, newValue: unknown) =>
        logAdminAction(db, { adminId: access.user!.id, action, targetUserId: shop.owner_id, oldValue: { shop: shop.shop_name, ...(oldValue as object) }, newValue })

    const setCode = async (code: string) => {
        const { data, error } = await db
            .from('shop_profiles')
            .update({ ussd_code: code, updated_at: new Date().toISOString() })
            .eq('id', shop.id)
            .not('ussd_code', 'is', null)
            .select('id')
        if (error?.code === '23505') return 'taken' as const
        if (error || !data?.length) return 'failed' as const
        return 'ok' as const
    }

    if (input.action === 'change') {
        const code = normalizeShopCode(input.code)
        if (!code) return NextResponse.json({ error: 'Use exactly 4 letters or numbers' }, { status: 400 })
        if (code === shop.ussd_code) return NextResponse.json({ success: true, code })
        const result = await setCode(code)
        if (result === 'taken') return NextResponse.json({ error: 'That code is taken' }, { status: 409 })
        if (result === 'failed') return NextResponse.json({ error: 'Could not change the code' }, { status: 500 })
        await log('ussd_shop_code_change', { code: shop.ussd_code }, { code })
        return NextResponse.json({ success: true, code })
    }

    if (input.action === 'rotate') {
        for (let attempt = 0; attempt < 6; attempt++) {
            const code = generateShopCode()
            if (code === shop.ussd_code) continue
            const result = await setCode(code)
            if (result === 'taken') continue
            if (result === 'failed') return NextResponse.json({ error: 'Could not rotate the code' }, { status: 500 })
            await log('ussd_shop_code_rotate', { code: shop.ussd_code }, { code })
            return NextResponse.json({ success: true, code })
        }
        return NextResponse.json({ error: 'We could not find a free code. Try again.' }, { status: 503 })
    }

    const active = input.action === 'enable'
    if (shop.ussd_active === active) return NextResponse.json({ success: true })
    const { error } = await db
        .from('shop_profiles')
        .update({ ussd_active: active, updated_at: new Date().toISOString() })
        .eq('id', shop.id)
    if (error) return NextResponse.json({ error: active ? 'Could not switch the code on' : 'Could not switch the code off' }, { status: 500 })
    await log(active ? 'ussd_shop_enable' : 'ussd_shop_disable', { active: !active }, { active })
    return NextResponse.json({ success: true })
}

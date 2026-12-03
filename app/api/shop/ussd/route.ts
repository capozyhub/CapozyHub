import { NextRequest, NextResponse } from 'next/server'
import { createRouteClient } from '@/lib/supabase-server'
import { createServerClient } from '@/lib/supabase'
import { limitDistributed } from '@/lib/distributed-rate-limit'
import { generateShopCode, normalizeShopCode } from '@/lib/ussd/codes'

/**
 * A shop owner's USSD code. Service role (the code columns are locked against browser writes),
 * so every query is scoped to the signed-in owner.
 */
async function currentUser() {
    const client = await createRouteClient()
    const { data: { user } } = await client.auth.getUser()
    return user
}

async function activationFee(db: any) {
    const { data } = await db.from('admin_settings').select('value').eq('key', 'ussd_shop_activation_fee').maybeSingle()
    const fee = parseFloat(String(data?.value ?? '50'))
    return Number.isFinite(fee) && fee >= 0 ? fee : 50
}

export async function GET() {
    const user = await currentUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const db = createServerClient() as any
    const { data: shop, error } = await db
        .from('shop_profiles')
        .select('ussd_code, ussd_active, approval_status, is_active')
        .eq('owner_id', user.id)
        .maybeSingle()
    if (error) return NextResponse.json({ error: 'Could not load your shop' }, { status: 500 })
    if (!shop) return NextResponse.json({ error: 'Create your shop first' }, { status: 404 })

    const [fee, wallet, profit] = await Promise.all([
        activationFee(db),
        db.from('wallets').select('balance').eq('user_id', user.id).maybeSingle(),
        db.from('shop_wallets').select('balance').eq('owner_id', user.id).maybeSingle(),
    ])

    return NextResponse.json({
        code: shop.ussd_code,
        active: shop.ussd_active,
        approved: shop.approval_status === 'approved' && shop.is_active,
        fee,
        walletBalance: Number(wallet.data?.balance ?? 0),
        profitBalance: Number(profit.data?.balance ?? 0),
    })
}

export async function POST(request: NextRequest) {
    const user = await currentUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    if (!(await limitDistributed('ussd-shop-manage', user.id, 8, 600)).allowed) {
        return NextResponse.json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 })
    }

    const body = await request.json().catch(() => null)
    const db = createServerClient() as any

    if (body?.action === 'activate') {
        if (body.paidFrom !== 'wallet' && body.paidFrom !== 'profit') {
            return NextResponse.json({ error: 'Choose what to pay with' }, { status: 400 })
        }
        // The RPC debits and activates in one transaction; a taken code rolls the debit back.
        for (let attempt = 0; attempt < 6; attempt++) {
            const { data, error } = await db.rpc('activate_shop_ussd', {
                p_owner_id: user.id, p_paid_from: body.paidFrom, p_code: generateShopCode(),
            })
            if (!error) return NextResponse.json({ success: true, code: data?.code })
            const message = error.message || ''
            if (message.includes('CODE_TAKEN')) continue
            if (message.includes('SHOP_NOT_FOUND')) return NextResponse.json({ error: 'Create your shop first' }, { status: 404 })
            if (message.includes('SHOP_NOT_APPROVED')) return NextResponse.json({ error: 'Your shop must be approved first' }, { status: 403 })
            if (message.includes('INSUFFICIENT_BALANCE')) return NextResponse.json({ error: 'That balance is too low for the activation fee' }, { status: 402 })
            console.error('[shop/ussd] activation failed:', message)
            return NextResponse.json({ error: 'Activation failed. Try again.' }, { status: 500 })
        }
        return NextResponse.json({ error: 'We could not create a code. Try again.' }, { status: 503 })
    }

    if (body?.action === 'change') {
        const code = normalizeShopCode(body.code)
        if (!code) return NextResponse.json({ error: 'Use exactly 4 letters or numbers' }, { status: 400 })
        // Only an activated shop has a code to change.
        const { data, error } = await db
            .from('shop_profiles')
            .update({ ussd_code: code, updated_at: new Date().toISOString() })
            .eq('owner_id', user.id)
            .eq('ussd_active', true)
            .select('id')
        if (error?.code === '23505') return NextResponse.json({ error: 'That code is taken' }, { status: 409 })
        if (error) return NextResponse.json({ error: 'Could not change the code' }, { status: 500 })
        if (!data?.length) return NextResponse.json({ error: 'Activate USSD first' }, { status: 403 })
        return NextResponse.json({ success: true, code })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
}

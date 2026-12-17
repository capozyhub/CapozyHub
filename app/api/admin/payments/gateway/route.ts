import { NextRequest, NextResponse } from 'next/server'
import { validateAdminAccess } from '@/lib/auth-utils'
import { createServerClient } from '@/lib/supabase'
import { __resetGatewayCache, getFlowGateway, moolreConfigured, moolreFeeSummary } from '@/lib/payments/gateway'
import { PAYMENT_FLOWS, planGatewaySwitch } from '@/lib/payments/gateway/switch'

/** Which gateway each payment flow uses, whether Moolre is set up, and the fee Moolre has really taken. Admin only. */
export async function GET() {
    const access = await validateAdminAccess(false)
    if (access.error || !access.user) return NextResponse.json({ success: false, error: access.error }, { status: access.status })

    // Service role: admin-only read of the payment settings.
    const db = createServerClient() as any
    __resetGatewayCache()
    const flows = await Promise.all(PAYMENT_FLOWS.map(async f => ({ id: f.id, label: f.label, gateway: await getFlowGateway(f.id, db) })))
    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const { count } = await db
        .from('payment_gateway_refs')
        .select('reference', { count: 'exact', head: true })
        .eq('gateway', 'moolre')
        .gte('created_at', since)
    return NextResponse.json({
        flows,
        moolreConfigured: moolreConfigured(),
        moolreLast24h: count ?? 0,
        moolreFee: await moolreFeeSummary(db),
    })
}

/** Switch one flow's gateway for new payments. Admin only (sub-admins excluded). Payments already started finish where they started. */
export async function PUT(request: NextRequest) {
    const access = await validateAdminAccess(false)
    if (access.error || !access.user) return NextResponse.json({ success: false, error: access.error }, { status: access.status })

    const body = await request.json().catch(() => ({}))
    const plan = planGatewaySwitch({ flow: body?.flow, target: body?.gateway, confirm: body?.confirm, moolreConfigured: moolreConfigured() })
    if (!plan.ok) return NextResponse.json({ error: plan.error }, { status: plan.status })

    const db = createServerClient() as any
    const { data: previous, error } = await db.rpc('set_payment_gateway', { p_flow: body.flow, p_gateway: body.gateway, p_admin: access.user.id })
    if (error) {
        console.error('[GatewaySwitch] failed:', error.message)
        return NextResponse.json({ error: 'Could not switch the payment gateway. Try again.' }, { status: 500 })
    }
    __resetGatewayCache()
    return NextResponse.json({ flow: body.flow, gateway: body.gateway, previous })
}

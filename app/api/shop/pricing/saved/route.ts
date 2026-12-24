import { NextResponse } from 'next/server'
import { createRouteClient } from '@/lib/supabase-server'
import { createServerClient } from '@/lib/supabase'

/**
 * The signed-in owner's saved data prices. Members cannot read shop_pricing themselves
 * (it holds wholesale prices), so this returns only the columns the pricing page needs.
 */
export async function GET() {
    const auth = await createRouteClient()
    const { data: { user } } = await auth.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const db = createServerClient() as any
    const { data: shop, error: shopError } = await db.from('shop_profiles').select('id').eq('owner_id', user.id).maybeSingle()
    if (shopError) return NextResponse.json({ error: 'Could not load your prices' }, { status: 500 })
    if (!shop) return NextResponse.json({ data: [] })

    const { data, error } = await db.from('shop_pricing').select('package_id, selling_price').eq('shop_id', shop.id)
    if (error) {
        console.error('[ShopPricing] saved prices read failed:', error.message)
        return NextResponse.json({ error: 'Could not load your prices' }, { status: 500 })
    }
    return NextResponse.json({ data: data ?? [] })
}

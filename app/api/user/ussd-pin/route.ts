import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { createRouteClient } from '@/lib/supabase-server'
import { createServerClient } from '@/lib/supabase'
import { limitDistributed } from '@/lib/distributed-rate-limit'
import { hashPin, isPin, isWeakPin } from '@/lib/ussd/pin'

/** The signed-in member's USSD wallet PIN. The table is service-role only, so every query is scoped to them. */
async function currentUser() {
    const client = await createRouteClient()
    const { data: { user } } = await client.auth.getUser()
    return user
}

export async function GET() {
    const user = await currentUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const db = createServerClient() as any
    const { data, error } = await db.from('ussd_wallet_pins').select('failed_attempts').eq('user_id', user.id).maybeSingle()
    if (error) return NextResponse.json({ error: 'Could not load your PIN status' }, { status: 500 })
    return NextResponse.json({ hasPin: !!data, locked: (data?.failed_attempts ?? 0) >= 3 })
}

export async function POST(request: NextRequest) {
    const user = await currentUser()
    if (!user?.email) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    // Setting a PIN also checks the password, so this must not be a password-guessing door.
    if (!(await limitDistributed('ussd-pin-set', user.id, 5, 600)).allowed) {
        return NextResponse.json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 })
    }

    const body = await request.json().catch(() => null)
    const pin = body?.pin
    const password = body?.password
    if (!isPin(pin)) return NextResponse.json({ error: 'The PIN must be 4 digits.' }, { status: 400 })
    if (isWeakPin(pin)) return NextResponse.json({ error: 'Choose a PIN that is harder to guess.' }, { status: 400 })
    if (typeof password !== 'string' || !password) return NextResponse.json({ error: 'Enter your password.' }, { status: 400 })

    // A borrowed, signed-in phone must not be able to set the PIN. A throwaway client, so the
    // check never touches the caller's session cookies.
    const checker = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
        auth: { persistSession: false, autoRefreshToken: false },
    })
    const { error: passwordError } = await checker.auth.signInWithPassword({ email: user.email, password })
    if (passwordError) return NextResponse.json({ error: 'That password is not correct.' }, { status: 400 })

    const db = createServerClient() as any
    const { error } = await db.from('ussd_wallet_pins').upsert(
        { user_id: user.id, pin_hash: hashPin(pin), failed_attempts: 0, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
    )
    if (error) return NextResponse.json({ error: 'Could not save your PIN. Try again.' }, { status: 500 })
    return NextResponse.json({ success: true })
}

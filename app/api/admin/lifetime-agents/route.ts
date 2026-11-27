import { NextRequest, NextResponse } from 'next/server'
import { createRouteClient } from '@/lib/supabase-server'
import { createServerClient } from '@/lib/supabase'
import { orIlikeContains, parseSearchTerm } from '@/lib/postgrest-search'

// Returns lifetime agents (role='agent', agent_expires_at=null) for dealer assignment search.
export async function GET(request: NextRequest) {
    try {
        const supabaseUserClient = await createRouteClient()
        const { data: { user: authUser }, error: authError } = await supabaseUserClient.auth.getUser()

        if (authError || !authUser) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        const { data: userData } = await supabaseUserClient
            .from('users')
            .select('role')
            .eq('id', authUser.id)
            .single()

        if (userData?.role !== 'admin') {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }

        const { searchParams } = new URL(request.url)
        const parsed = parseSearchTerm(searchParams.get('q'))
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
        const q = parsed.term

        const supabase = createServerClient()

        let query = supabase
            .from('users')
            .select('id, email, first_name, last_name, phone_number, role, agent_expires_at')
            .eq('role', 'agent')
            .is('agent_expires_at', null)
            .order('first_name', { ascending: true })
            .limit(20)

        if (q) {
            query = query.or(orIlikeContains(['email', 'first_name', 'last_name'], q))
        }

        const { data, error } = await query

        if (error) throw error

        return NextResponse.json(data || [])
    } catch (error: any) {
        console.error('[LifetimeAgentsFetch]', error)
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
}

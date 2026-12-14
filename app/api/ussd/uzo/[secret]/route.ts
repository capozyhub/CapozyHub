import { NextRequest, NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import { createServerClient } from '@/lib/supabase'
import { advance, start, type Reply, type UssdState } from '@/lib/ussd/engine'
import { createUssdServices } from '@/lib/ussd/services'
import { isValidUssdSecret, parseUzoRequest, uzoReply } from '@/lib/ussd/uzo'
import { TEXT } from '@/lib/ussd/labels'

/** How long an unfinished request stays resumable. */
const RESUME_MINUTES = 30

/**
 * Uzo's application URL: /api/ussd/uzo/<USSD_CALLBACK_SECRET>.
 * Never log the request body: a key press can be a one-time code for a payment.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ secret: string }> }) {
    const { secret } = await params
    if (!isValidUssdSecret(secret)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const req = parseUzoRequest(await request.json().catch(() => null))
    if (!req) return NextResponse.json(uzoReply(TEXT.error, true))
    if (req.kind === 'end') {
        // A hang-up must not leave a half-typed registration (card number, birth date) in the session row.
        await emptySession(req.sessionId, req.msisdn)
        return NextResponse.json(uzoReply(TEXT.goodbye, true))
    }

    try {
        const db = createServerClient() as any
        const services = createUssdServices(db, req.sessionId, req.network)

        const { data: row, error } = await db
            .from('ussd_sessions')
            .select('mobile, state, completed, steps')
            .eq('session_id', req.sessionId)
            .maybeSingle()
        if (error) throw new Error(error.message)

        let reply: Reply
        if (req.kind === 'start') {
            // A session id that already exists is a repeat or a replay: never reopen it.
            if (row) return NextResponse.json(uzoReply(TEXT.error, true))
            waitUntil(clearStaleRegistrations(db))
            const saved = req.shopCode ? null : await findUnfinished(db, req.msisdn)
            reply = await start(req.msisdn, services, { shopCode: req.shopCode, saved })
            const { error: insertError } = await db.from('ussd_sessions').insert({
                session_id: req.sessionId, mobile: req.msisdn, operator: req.network, steps: 1,
                state: reply.state ?? null, completed: reply.end,
            })
            if (insertError) throw new Error(insertError.message)
        } else {
            // The number must be the one that opened the session.
            if (!row || row.completed || !row.state || row.mobile !== req.msisdn) {
                return NextResponse.json(uzoReply(TEXT.error, true))
            }
            reply = await advance(req.msisdn, row.state as UssdState, req.input, services)
            const { error: updateError } = await db
                .from('ussd_sessions')
                .update({
                    steps: (row.steps ?? 0) + 1,
                    state: reply.end ? null : reply.state,
                    ...(reply.end ? { completed: true } : {}),
                    updated_at: new Date().toISOString(),
                })
                .eq('session_id', req.sessionId)
            if (updateError) throw new Error(updateError.message)
        }

        return NextResponse.json(uzoReply(reply.message, reply.end))
    } catch (e) {
        console.error('[USSD] request failed:', e instanceof Error ? e.message : e)
        await emptySession(req.sessionId, req.msisdn)
        return NextResponse.json(uzoReply(TEXT.error, true))
    }
}

/**
 * The caller's last unfinished session, if it got far enough to be worth resuming. It is
 * closed here, so it is offered once.
 */
async function findUnfinished(db: any, msisdn: string): Promise<UssdState | null> {
    const { data } = await db
        .from('ussd_sessions')
        .select('session_id, state')
        .eq('mobile', msisdn)
        .eq('completed', false)
        .not('state', 'is', null)
        .gte('updated_at', new Date(Date.now() - RESUME_MINUTES * 60_000).toISOString())
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle()
    if (!data) return null

    const state = data.state as UssdState
    // A registration's session row is also emptied: it holds the applicant's card number and birth date.
    await db.from('ussd_sessions').update({ completed: true, ...(state.product === 'afa' ? { state: null } : {}) }).eq('session_id', data.session_id)
    const unfinished = state.step === 'resume' ? state.saved : state
    // A registration holds the applicant's card number and birth date: it is never offered again.
    if (unfinished?.product === 'afa') return null
    return unfinished && !['home', 'code', 'network', 'otp'].includes(unfinished.step) ? unfinished : null
}

/** Closes a session and drops what it holds. Best effort: a failure here must not change the reply. */
async function emptySession(sessionId: string, msisdn: string) {
    try {
        const db = createServerClient() as any
        await db.from('ussd_sessions').update({ state: null, completed: true }).eq('session_id', sessionId).eq('mobile', msisdn)
    } catch (e) {
        console.error('[USSD] could not empty a session:', e instanceof Error ? e.message : e)
    }
}

/**
 * An abandoned registration keeps what was typed in its session row. Clear it an hour after
 * the last key press, so a caller who hung up does not leave a card number behind.
 */
async function clearStaleRegistrations(db: any) {
    const { error } = await db
        .from('ussd_sessions')
        .update({ state: null, completed: true })
        .eq('state->>product', 'afa')
        .lt('updated_at', new Date(Date.now() - 60 * 60_000).toISOString())
    if (error) console.error('[USSD] could not clear old registrations:', error.message)
}

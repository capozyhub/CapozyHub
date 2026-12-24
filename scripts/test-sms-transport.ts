// Guard: the SMS transport talks to the SMS API correctly and never throws.
// Run: npx tsx scripts/test-sms-transport.ts
import { sendSMS, isSmsConfigured } from '../lib/sms-service'

let failed = 0
const ok = (c: boolean, m: string) => { if (!c) { failed++; console.error('FAIL', m) } else console.log('ok  ', m) }

async function main() {
    delete process.env.SMS_API_KEY
    ok(!isSmsConfigured(), 'not configured without a key')
    ok((await sendSMS({ recipient: '0551234567', message: 'hello' })).error === 'SMS is not configured', 'clean failure without a key')

    process.env.SMS_API_KEY = 'test_key'
    process.env.SMS_SENDER_ID = 'TestID'
    ok(isSmsConfigured(), 'configured with a key')

    const realFetch = globalThis.fetch
    let seen: any = null
    const mock = (status: number, json: any) => {
        globalThis.fetch = (async (url: any, init: any) => {
            if (String(url).includes('/sms/')) seen = { url: String(url), init }
            return { ok: status < 400, status, json: async () => json } as any
        }) as any
    }

    mock(200, { success: true, data: { campaignId: 'c1', sent: 1, failed: 0 } })
    let r = await sendSMS({ recipient: '0551234567', message: 'hello' })
    ok(r.success && r.messageId === 'c1', 'success returns campaign id')
    ok(seen.url.endsWith('/sms/send'), 'posts to /sms/send')
    ok(seen.init.headers.Authorization === 'test_key', 'raw key in Authorization header')
    ok(JSON.parse(seen.init.body).sender === 'TestID', 'default sender applied')

    mock(402, { success: false, error: { message: 'x' } })
    r = await sendSMS({ recipient: '0551234567', message: 'hello' })
    ok(!r.success && /credits/i.test(r.error || ''), '402 maps to credits message')

    mock(200, { success: true, data: { campaignId: 'c2', sent: 0, failed: 1 } })
    r = await sendSMS({ recipient: '0551234567', message: 'hello' })
    ok(!r.success, 'all-failed send is a failure')

    globalThis.fetch = (async () => { throw new Error('boom') }) as any
    r = await sendSMS({ recipient: '0551234567', message: 'hello' })
    ok(!r.success && !/boom/.test(r.error || ''), 'network error is a clean failure')

    globalThis.fetch = realFetch
    if (failed) process.exit(1)
}
main()

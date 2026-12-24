// Guard: order-confirmation SMS obey the admin switches, and API orders are never texted.
// Run: npx tsx scripts/test-order-sms.ts
import { sendOrderSms, type OrderSmsInput } from '../lib/order-sms'
import { DEFAULT_SMS_TEMPLATES, parseSmsSettings, unknownPlaceholders } from '../lib/sms-settings'

let failed = 0
const ok = (c: boolean, m: string) => { if (!c) { failed++; console.error('FAIL', m) } else console.log('ok  ', m) }

let shopRow: Record<string, string> = { shop_name: 'Ama Data', owner_phone: '0201234567' }

function fakeDb(settings: unknown) {
    return {
        from: (table: string) => ({
            select: () => ({
                eq: () => ({
                    maybeSingle: async () => ({
                        data: table === 'admin_settings' ? { value: settings } : shopRow,
                    }),
                }),
            }),
        }),
    }
}

async function run(settings: unknown, input: Partial<OrderSmsInput>) {
    const sent: any[] = []
    await sendOrderSms(
        { channel: 'web', product: 'data', recipient: '0241234567', reference: 'CZ-1', size: '5GB', network: 'MTN', ...input },
        { db: fakeDb(settings), send: (async (o: any) => { sent.push(o); return { success: true } }) as any },
    )
    return sent
}

const allOn = {
    enabled: { web: true, shop: true },
    products: { web_data: true, web_airtime: true, web_afa: true, shop_data: true, shop_airtime: true, shop_afa: true },
}

async function main() {
    ok((await run(undefined, {})).length === 0, 'everything is off until an admin switches it on')
    ok((await run(allOn, {})).length === 1, 'sends when switched on')
    ok((await run({ ...allOn, enabled: { web: false, shop: true } }, {})).length === 0, 'web switch off blocks web')
    ok((await run({ ...allOn, products: { ...allOn.products, web_data: false } }, {})).length === 0, 'product switch off blocks it')
    ok((await run(allOn, { reference: 'API-abc' })).length === 0, 'API- reference is never texted')
    ok((await run(allOn, { apiKeyId: 'key1' })).length === 0, 'order with an API key is never texted')
    ok((await run(allOn, { product: 'airtime', apiKeyId: 'key1', message: 'x' })).length === 0, 'custom wording does not bypass the API rule')

    const [shop] = await run(allOn, { channel: 'shop', shopId: 's1' })
    ok(shop.message.includes('Ama Data') && shop.message.includes('0201234567'), 'shop name and phone are filled')
    ok(shop.reference === 'shop_data-CZ-1', 'reference is stable for one order')

    shopRow = { shop_name: 'WIN CASH visit evil.com now', owner_phone: 'call http://evil.com' }
    const [bad] = await run(allOn, { channel: 'shop', shopId: 's1' })
    ok(!/evil|WIN CASH|WhatsApp/i.test(bad.message) && bad.message.startsWith('Your shop'), 'unsafe shop text never reaches the message')

    for (const [key, template] of Object.entries(DEFAULT_SMS_TEMPLATES)) {
        ok(unknownPlaceholders(key as any, template).length === 0, `default ${key} uses only known placeholders`)
    }
    ok(unknownPlaceholders('web_data', 'Hi {shop_name}').length === 1, 'shop placeholders are refused on web messages')
    ok(parseSmsSettings('not json').enabled.web === false, 'a broken stored value stays off')
    if (failed) process.exit(1)
}
main()

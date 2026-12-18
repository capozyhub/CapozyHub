/**
 * Guard: while Moolre takes USSD payments we add no payment or USSD fee, and only our own registry
 * (never metadata) can make the processor expect a fee-free amount.
 *
 *   npx tsx scripts/test-moolre-no-fees.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolveShopDataFees, shopDataTotal } from '../lib/shop-checkout'

const read = (p: string) => readFileSync(p, 'utf8')

async function main() {
    // No database read at all when fee-free, and the total is the listed price.
    const fees = await resolveShopDataFees(null, 'shop', true, true)
    assert.deepEqual(fees, { paystackPercent: 0, ussdPercent: 0 })
    assert.equal(shopDataTotal(12.5, fees.paystackPercent, fees.ussdPercent).totalPesewas, 1250)

    const processor = read('lib/shop-order-processor.ts')
    assert.ok(processor.includes("metadata.channel === 'ussd' && (await gatewayFor(reference, db)) === 'moolre'"),
        'the processor must take the gateway from the registry')
    assert.ok(!/metadata\.(no_?payment_?fees|noPaymentFees|gateway)/i.test(processor), 'metadata must not switch fees off')

    const services = read('lib/ussd/services.ts')
    assert.ok(services.includes("{ flow: 'ussd', gateway: await gateway() }"), 'charge on the gateway the sale was priced for')

    // Website checkouts never pass the flag, so their fees are unchanged.
    for (const route of ['app/api/shop/charge/route.ts', 'app/api/shop/initialize/route.ts', 'app/api/shop/afa/charge/route.ts', 'app/api/shop/afa/initialize/route.ts']) {
        assert.ok(!read(route).includes('noPaymentFees'), `${route} must keep its fees`)
    }
    console.log('moolre no-fee guard: OK')
}
main().catch(e => { console.error(e); process.exit(1) })

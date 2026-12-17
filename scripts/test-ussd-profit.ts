// Guard: a shop owner's profit on a USSD sale is paid once, after payment, by the webhook processors.
// Source-level checks, so it needs no database. Run: npx tsx scripts/test-ussd-profit.ts
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

let failed = 0
function check(name: string, ok: boolean) {
    if (!ok) { failed++; console.error(`FAIL: ${name}`) }
}
function walk(dir: string): string[] {
    return readdirSync(dir).flatMap(f => {
        const p = join(dir, f)
        return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []
    })
}
const read = (p: string) => readFileSync(p, 'utf8')

// 1. Nothing the caller can reach (menus, session, charge setup) credits a shop wallet.
const CREDIT = /credit_shop_|creditShop|shop_wallets|shop_wallet_transactions/
for (const f of [...walk('lib/ussd'), ...walk('app/api/ussd')]) {
    check(`no profit credit in ${f}`, !CREDIT.test(read(f)))
}

// 2. The USSD shop checkout helpers only price and insert the pending order. They never credit.
for (const f of ['lib/shop-rc-checkout.ts']) check(`no profit credit in ${f}`, !CREDIT.test(read(f)))

// 3. The webhook routes every shop reference to a processor that credits after payment.
const hook = read('app/api/webhooks/paystack/route.ts')
for (const [prefix, fn] of [['RC-', 'processRCShopOrder'], ['SHOPAFA-', 'processShopAfaOrder'], ['SHOP-', 'processShopOrder']]) {
    check(`webhook sends ${prefix} to ${fn}`, hook.includes(`startsWith('${prefix}')`) && hook.includes(fn))
}

// 4. Results checker: the credit sits after the atomic claim and on both replay branches.
const rc = read('lib/results-checker-service.ts')
const rcFn = rc.slice(rc.indexOf('export async function processRCShopOrder'))
const claim = rcFn.indexOf(".neq('payment_status', 'completed')")
const calls = [...rcFn.matchAll(/creditRcShopProfit\(/g)].map(m => m.index!)
check('RC credit is called from three places (paid, replay, lost race)', calls.length === 3)
check('RC first credit comes after the claim', calls.some(i => i > claim) && claim > 0)
check('RC credit is idempotent on the reference', rc.includes('`RC-SHOP-CREDIT-${reference}`'))
check('RC credit failure is recorded', rc.includes('rc_profit_credit_failed'))

// 5. Data and airtime: profit comes from the DB-verified order and is credited once per shop order.
const sop = read('lib/shop-order-processor.ts')
check('shop order profit is credited after the order is created', sop.indexOf('creditShopProfit(orderId!)') > sop.indexOf(".from('shop_orders')"))
check('shop order replay repairs the credit', sop.includes('repairOpenOrder'))

// 6. AFA: credited after the registration exists, never from the staging row at checkout.
const afa = read('lib/shop-afa-order-processor.ts')
check('AFA profit is credited after the order insert', afa.indexOf("rpc('credit_shop_afa_profit'") > afa.indexOf("from('afa_orders')"))

// 7. The USSD fee is the admin's, never the shop's: it is added to the charge and verified against
// server-held values, and it is not part of any profit figure.
const afaCheckout = read('lib/shop-afa-checkout.ts')
check('AFA total carries the USSD fee', afaCheckout.includes('sellingPrice + paystackFee + ussdFee'))
check('AFA profit excludes the USSD fee', /profit,\s*\n\s*ussdFee/.test(afaCheckout) && !afaCheckout.includes('profit + ussdFee'))
check('AFA webhook expects the staged USSD fee', afa.includes('stagedPaystackFee + stagedUssdFee'))
const rcCheckout = read('lib/shop-rc-checkout.ts')
check('RC order total includes the USSD fee', rcCheckout.includes('total_paid: checkout.totalPesewas / 100'))
check('RC shop markup excludes the USSD fee', rcCheckout.includes('shop_markup: breakdown.shopMarkup'))
check('airtime webhook accepts the USSD fee', sop.includes('originalAmount + feeAmount + ussdFeeOf'))
check('airtime shop fee split excludes the USSD fee', sop.includes('totalFeeAmount - airtimeUssdFee'))

if (failed) { console.error(`${failed} USSD profit check(s) failed`); process.exit(1) }
console.log('USSD profit: all checks passed')

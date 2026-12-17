/**
 * Manual probe: send one small Moolre MoMo prompt to YOUR phone and show who pays the fee.
 * It uses the same adapter the app uses, but touches no database, so it settles nothing.
 *
 *   npx tsx --env-file=.env.local scripts/probe-moolre-charge.ts <phone> <MTN|VOD|ATL> [amountGhs]
 *   e.g. npx tsx --env-file=.env.local scripts/probe-moolre-charge.ts 0241234567 MTN 1
 *
 * Needs MOOLRE_COLLECT_USER, MOOLRE_COLLECT_PUBKEY, MOOLRE_COLLECT_ACCOUNT (and MOOLRE_BASE_URL for sandbox).
 * Never prints a key or a response body. Amount is capped at GHS 5.
 */
import { createMoolreGateway } from '../lib/payments/gateway/moolre'
import type { MomoNetwork } from '../lib/payments/gateway/types'

const [phone, network, amountArg] = process.argv.slice(2)
const amount = amountArg ? Number(amountArg) : 1

function die(msg: string): never { console.error(msg); process.exit(1) }

if (!phone || !/^0[0-9]{9}$/.test(phone)) die('Give a local number, like 0241234567.')
if (!['MTN', 'VOD', 'ATL'].includes(network ?? '')) die('Network must be MTN, VOD (Telecel) or ATL (AT).')
if (!Number.isFinite(amount) || amount < 0.5 || amount > 5) die('Amount must be between GHS 0.50 and GHS 5.00 for a probe.')
const missing = ['MOOLRE_COLLECT_USER', 'MOOLRE_COLLECT_PUBKEY', 'MOOLRE_COLLECT_ACCOUNT'].filter(k => !process.env[k])
if (missing.length) die(`Missing in .env.local: ${missing.join(', ')}`)

const reference = `PROBE-${Date.now()}`
const ctx = { phone, network: network as MomoNetwork, amountGhs: amount, metadata: {} }
const gw = createMoolreGateway({
    fetch,
    user: process.env.MOOLRE_COLLECT_USER!,
    pubkey: process.env.MOOLRE_COLLECT_PUBKEY!,
    account: process.env.MOOLRE_COLLECT_ACCOUNT!,
    baseUrl: process.env.MOOLRE_BASE_URL,
    loadContext: async () => ctx,
})
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main() {
    console.log(`Gateway: ${process.env.MOOLRE_BASE_URL || 'https://api.moolre.com'} (live unless this says sandbox)`)
    console.log(`Reference: ${reference}`)
    console.log(`Charging GHS ${amount.toFixed(2)} to ${phone.slice(0, 3)}****${phone.slice(-3)} on ${network}...`)

    let r = await gw.chargeMomo({ reference, amountGhs: amount, email: 'probe@example.com', phone, network: network as MomoNetwork })
    console.log(`Charge result: ${r.kind} (${r.status}). ${r.displayText}`)

    if (r.kind === 'otp') {
        // Moolre says the code step is removed for this account, so this should not happen. If it does, say so.
        const code = process.env.PROBE_OTP
        if (!code) die('Moolre asked for an SMS code, which should be switched off. Tell Moolre, or rerun with PROBE_OTP=<code>.')
        const o = await gw.submitOtp({ reference, otp: code })
        console.log(`Code result: ${o.outcome}`)
        if (o.outcome !== 'accepted') die('The code was not accepted.')
    } else if (r.kind === 'failed') {
        die('Moolre refused the charge. Nothing was sent to your phone.')
    } else if (r.kind === 'unknown') {
        console.log('Outcome unknown: a prompt may still arrive. Polling the status anyway; do not retry.')
    }

    console.log('Approve the prompt on your phone now. Checking every 4 seconds for up to 3 minutes...')
    for (let i = 0; i < 45; i++) {
        await sleep(4000)
        const s = await gw.checkStatus(reference)
        if (s.state === 'success' && s.tx) {
            const charged = s.tx.amount / 100
            const net = s.tx.netPesewas != null ? s.tx.netPesewas / 100 : null
            console.log('\nPaid.')
            console.log(`  The customer paid:        GHS ${charged.toFixed(2)}`)
            if (net == null) {
                console.log('  What reached the account:  not reported by Moolre')
            } else {
                const fee = charged - net
                console.log(`  What reached the account:  GHS ${net.toFixed(2)}`)
                console.log(`  Moolre kept:               GHS ${fee.toFixed(2)} (${((fee / charged) * 100).toFixed(2)}%)`)
                console.log(fee > 0.005
                    ? '  => The fee is taken from the payment: the account receives less than the customer paid.'
                    : '  => No fee was taken from this payment: check the Moolre dashboard for a separate fee charge.')
            }
            console.log('\nAlso open the Moolre dashboard and compare the wallet balance change with the numbers above.')
            return
        }
        if (s.state === 'failed') die(`Failed: ${s.displayText || 'the payment was declined or cancelled'}.`)
        process.stdout.write(s.state === 'unreachable' ? 'x' : '.')
    }
    console.log('\nStill pending after 3 minutes. Do not retry with a new reference. Check the Moolre dashboard for this reference.')
}
main().catch(e => { console.error('Probe error:', e instanceof Error ? e.message : 'unknown'); process.exit(1) })

/**
 * Guard test for the Uzo USSD flow: the menus run against fake services.
 * Run: npx tsx scripts/test-ussd-flow.ts
 */
import assert from 'node:assert/strict'
import { advance, start, type Purchase, type UssdServices, type UssdState, type Reply } from '../lib/ussd/engine'
import { isValidUssdSecret, parseUzoRequest, uzoReply } from '../lib/ussd/uzo'
import { isUssdPackage, pickMomoPrice } from '../lib/ussd/pricing'
import { storefrontGateOn } from '../lib/ussd/gate'
import { parseDob, parseGhanaCard, parseLocation, parseName, toFormData } from '../lib/ussd/afa-input'
import { validateAfaRegistration } from '../lib/afa-validation'
import { TEXT, menuLabelsProblem, shopLabel, sizeLabel } from '../lib/ussd/labels'
import { ADMIN_PRODUCT_NAMES, DEFAULT_MENU_LABELS, FORBIDDEN_ON_SCREEN, visibleProducts, PRODUCT_NETWORKS, PRODUCTS, nameProblem, networkName, parseHidden, productName, rowsToMenuLabels, serializeHidden } from '../lib/ussd/menu-labels'
import { DATA_NETWORKS } from '../lib/network-stock'

/** Words Uzo does not permit on screen. */
const FORBIDDEN = FORBIDDEN_ON_SCREEN

const ME = '0241234567' // an MTN prefix
const bundles = Array.from({ length: 7 }, (_, i) => ({ id: `p${i + 1}`, size: `${i + 1}GB`, price: (i + 1) * 5 }))

function fakes(over: Partial<UssdServices> = {}) {
    const paid: Array<{ method: string; purchase: Purchase }> = []
    let claimed = false
    const services: UssdServices = {
        settings: async () => ({ enabled: true, shopCodeRequired: false, labels: DEFAULT_MENU_LABELS }),
        isMember: async () => false,
        shopOpen: async () => true,
        airtimeLimits: async () => ({ min: 1, max: 500 }),
        quoteAirtime: async (_m, _n, amount) => ({ size: `GHS ${amount.toFixed(2)}`, total: amount + 0.5 }),
        airtimeWallet: async () => null,
        voucherTypes: async () => [{ id: 't1', name: 'WAEC' }, { id: 't2', name: 'BECE' }],
        voucherMax: async () => 10,
        quoteVoucher: async (_m, id, qty) => ({ size: `${qty} x ${id === 't1' ? 'WAEC' : 'BECE'}`, total: qty * 20 }),
        voucherWallet: async () => null,
        afaAvailable: async () => true,
        quoteAfa: async () => ({ size: 'AFA registration', total: 30 }),
        afaWallet: async () => null,
        hasPendingOtp: async () => false,
        submitOtp: async () => 'expired',
        findShop: async code => (code === 'AB12' ? { id: 's1', slug: 'shop', name: 'Ama Shop' } : null),
        listBundles: async () => bundles,
        quote: async (_m, id) => ({ size: bundles.find(b => b.id === id)!.size, total: bundles.find(b => b.id === id)!.price }),
        isBlacklisted: async () => false,
        wallet: async () => null,
        payMomo: async (_m, purchase) => { paid.push({ method: 'momo', purchase }); return { ok: true } },
        payWallet: async (_m, purchase) => { paid.push({ method: 'wallet', purchase }); return { ok: true } },
        claimSubmit: async () => (claimed ? false : (claimed = true)),
        ...over,
    }
    return { services, paid }
}

async function press(services: UssdServices, from: Reply, ...inputs: string[]): Promise<Reply> {
    let reply = from
    for (const input of inputs) {
        assert.equal(reply.end, false, `session ended before "${input}": ${reply.message}`)
        reply = await advance(ME, reply.state as UssdState, input, services)
        assert.ok(reply.message.length <= 182, `screen too long (${reply.message.length}): ${reply.message}`)
        assert.doesNotMatch(reply.message, FORBIDDEN, `forbidden word on screen: ${reply.message}`)
    }
    return reply
}

async function main() {
    // A guest buys for themselves with MoMo.
    {
        const { services, paid } = fakes()
        const end = await press(services, await start(ME, services), '1', '1', '2', '1', '1')
        assert.equal(end.end, true)
        assert.deepEqual(paid.map(p => [p.method, p.purchase.packageId, p.purchase.recipient, p.purchase.total]), [['momo', 'p2', ME, 10]])
    }
    // "More" keeps the numbering tied to the page that was shown.
    {
        const { services, paid } = fakes()
        await press(services, await start(ME, services), '1', '1', '6', '2', '1', '1')
        assert.equal(paid[0].purchase.packageId, 'p7')
    }
    // A number from another network is refused; nothing is charged.
    {
        const { services, paid } = fakes()
        const reply = await press(services, await start(ME, services), '1', '1', '1', '2', '0201234567')
        assert.equal(reply.state!.step, 'phone')
        assert.equal(paid.length, 0)
    }
    // A price that moved is shown again, not charged.
    {
        let total = 5
        const { services, paid } = fakes({ quote: async () => ({ size: '1GB', total }) })
        const confirm = await press(services, await start(ME, services), '1', '1', '1', '1')
        total = 9
        const again = await press(services, confirm, '1')
        assert.equal(again.state!.step, 'confirm')
        assert.equal(again.state!.total, 9)
        assert.equal(paid.length, 0)
    }
    // A member pays from the Capozy Wallet with no PIN, and one session pays once.
    {
        const { services, paid } = fakes({ wallet: async () => ({ balance: 100, total: 4 }) })
        const pay = await press(services, await start(ME, services), '1', '1', '1', '1', '1')
        assert.match(pay.message, /Capozy Wallet/)
        assert.doesNotMatch(pay.message, /PIN/i)
        const end = await press(services, pay, '2')
        assert.equal(end.end, true)
        await assert.doesNotReject(advance(ME, pay.state as UssdState, '2', services)) // replayed key press
        // The wallet pays the member price; MoMo would have paid the guest price.
        assert.deepEqual(paid.map(p => [p.method, p.purchase.total]), [['wallet', 4]])
    }
    // A number blacklisted after it was entered is not charged.
    {
        let blocked = false
        const { services, paid } = fakes({ isBlacklisted: async () => blocked })
        const confirm = await press(services, await start(ME, services), '1', '1', '1', '1')
        blocked = true
        assert.equal((await press(services, confirm, '1')).end, true)
        assert.equal(paid.length, 0)
    }
    // Too little balance: the wallet is not even offered, and the confirm goes straight to Mobile Money.
    {
        const { services, paid } = fakes({ wallet: async () => ({ balance: 1, total: 4 }) })
        const end = await press(services, await start(ME, services), '1', '1', '1', '1', '1')
        assert.equal(end.end, true)
        assert.doesNotMatch(end.message, /Wallet/)
        assert.deepEqual(paid.map(p => p.method), ['momo'])
    }
    // A balance that drops after the pay screen was drawn: option 2 is refused, nothing is debited.
    {
        let balance = 100
        const { services, paid } = fakes({ wallet: async () => ({ balance, total: 4 }) })
        const pay = await press(services, await start(ME, services), '1', '1', '1', '1', '1')
        balance = 1
        const again = await press(services, pay, '2')
        assert.equal(again.state!.step, 'pay')
        assert.doesNotMatch(again.message, /Wallet/)
        assert.equal(paid.length, 0)
    }
    // A shop sale never offers the wallet.
    {
        const { services, paid } = fakes({ wallet: async () => ({ balance: 100, total: 4 }) })
        const end = await press(services, await start(ME, services, { shopCode: 'AB12' }), '1', '1', '1', '1', '1')
        assert.equal(end.end, true)
        assert.equal(paid[0].method, 'momo')
        assert.equal(paid[0].purchase.shop?.id, 's1')
    }
    // Storefront mode: a guest only gets in with a shop code.
    {
        const { services } = fakes({ settings: async () => ({ enabled: true, shopCodeRequired: true, labels: DEFAULT_MENU_LABELS }) })
        const gate = await start(ME, services)
        assert.equal(gate.state!.step, 'code')
        assert.equal((await press(services, gate, 'ZZ99')).state!.step, 'code')
        assert.equal((await press(services, gate, 'AB12')).state!.shop?.id, 's1')
    }
    // Switched off means off.
    {
        const { services } = fakes({ settings: async () => ({ enabled: false, shopCodeRequired: false, labels: DEFAULT_MENU_LABELS }) })
        assert.equal((await start(ME, services)).end, true)
    }
    // The gate is on unless explicitly off: a missing setting must not open the menu to guests.
    assert.deepEqual([undefined, null, '', 'true', true, 'false'].map(storefrontGateOn), [true, true, true, true, true, false])
    // A member skips the shop code; a guest cannot get past the gate at any step, even mid-session.
    {
        const gated = { settings: async () => ({ enabled: true, shopCodeRequired: true, labels: DEFAULT_MENU_LABELS }) }
        const member = fakes({ ...gated, isMember: async () => true })
        assert.equal((await start(ME, member.services)).state!.step, 'home')
        const guest = fakes(gated)
        const stolen: UssdState = { step: 'bundles', network: 'MTN', page: 0, options: { '1': 'p1' } }
        assert.equal((await advance(ME, stolen, '1', guest.services)).state!.step, 'code')
        // A saved session of a shop that has since closed is not resumed.
        const closed = fakes({ ...gated, shopOpen: async () => false })
        const saved: UssdState = { step: 'bundles', shop: { id: 's1', slug: 'shop', name: 'Ama Shop' }, network: 'MTN', page: 0 }
        const resume = await start(ME, closed.services, { saved })
        const back = await advance(ME, resume.state as UssdState, '1', closed.services)
        assert.equal(back.state!.step, 'code')
        assert.equal(closed.paid.length, 0)
    }    // Airtime. The admin writes the caller name; until then it is not on the menu.
    {
        const named = rowsToMenuLabels(true, [{ scope: 'airtime', network: '', label: 'Credit' }])
        const withAirtime = { settings: async () => ({ enabled: true, shopCodeRequired: false, labels: named }) }

        // Not named: the home screen has no airtime.
        assert.doesNotMatch((await start(ME, fakes().services)).message, /Credit|Airtime/)

        // A shop sells it for Mobile Money; the recipient number is checked against the network.
        const shopSale = fakes(withAirtime)
        const home = await start(ME, shopSale.services, { shopCode: 'AB12' })
        assert.match(home.message, /2\. Credit/)
        const networks = await press(shopSale.services, home, '2')
        // Airtime has MTN, Red and AT: no iShare or BigTime.
        assert.match(networks.message, /1\. Yello\n2\. Red\n3\. AT\n0\. Back/)
        const prompt = await press(shopSale.services, networks, '1')
        assert.equal(prompt.state!.step, 'amount')
        assert.match(prompt.message, /1 to 500/)
        // Not an amount, too many decimals, and outside the limits: nothing moves forward.
        for (const bad of ['abc', '5.555', '0.00', '600', '-5']) {
            assert.equal((await press(shopSale.services, prompt, bad)).state!.step, 'amount', bad)
        }
        const who = await press(shopSale.services, prompt, '10')
        assert.equal(who.state!.step, 'who')
        const confirm = await press(shopSale.services, who, '1')
        assert.match(confirm.message, /GHS 10\.00/)
        assert.match(confirm.message, /GHS 10\.50/)
        assert.doesNotMatch(confirm.message, /Capozy Wallet/) // a shop sale is Mobile Money
        const end = await press(shopSale.services, confirm, '1')
        assert.equal(end.end, true)
        assert.deepEqual(shopSale.paid.map(p => [p.method, p.purchase.product, p.purchase.amount, p.purchase.total, p.purchase.shop?.id]), [['momo', 'airtime', 10, 10.5, 's1']])
        // Back from the amount screen returns to the networks; from who, to the amount.
        assert.equal((await press(shopSale.services, prompt, '0')).state!.step, 'network')
        assert.equal((await press(shopSale.services, who, '0')).state!.step, 'amount')
        // Another number on the wrong network is refused, nothing is charged.
        const other = await press(fakes(withAirtime).services, who, '2', '0201234567')
        assert.equal(other.state!.step, 'phone')

        // A member buys from the Capozy Wallet. The recipient gets exactly the amount typed.
        const member = fakes({ ...withAirtime, isMember: async () => true, airtimeWallet: async () => ({ balance: 50, total: 10.5 }) })
        const mHome = await start(ME, member.services)
        const mConfirm = await press(member.services, mHome, '2', '1', '10', '1')
        assert.match(mConfirm.message, /Paid from your Capozy Wallet/)
        const mEnd = await press(member.services, mConfirm, '1')
        assert.equal(mEnd.end, true)
        assert.deepEqual(member.paid.map(p => [p.method, p.purchase.product, p.purchase.amount, p.purchase.total, p.purchase.shop]), [['wallet', 'airtime', 10, 10.5, undefined]])

        // A wallet that cannot cover it, or no account at all: nothing is charged, and no Mobile Money is offered.
        for (const airtimeWallet of [async () => ({ balance: 5, total: 10.5 }), async () => null]) {
            const poor = fakes({ ...withAirtime, isMember: async () => true, airtimeWallet })
            const c = await press(poor.services, await start(ME, poor.services), '2', '1', '10', '1')
            const result = await press(poor.services, c, '1')
            assert.equal(result.end, true)
            assert.doesNotMatch(result.message, /Mobile Money prompt|Approve/)
            assert.equal(poor.paid.length, 0)
        }
        // No account at all (gate off): stopped at the network pick, before any priced screen.
        const guest = fakes(withAirtime)
        const guestEnd = await press(guest.services, await start(ME, guest.services), '2', '1')
        assert.equal(guestEnd.end, true)
        assert.match(guestEnd.message, /shop code/)
        // A wallet price that moved since the confirm screen is not charged.
        const moved = fakes({ ...withAirtime, isMember: async () => true, airtimeWallet: async () => ({ balance: 50, total: 11 }) })
        const mc = await press(moved.services, await start(ME, moved.services), '2', '1', '10', '1')
        assert.equal((await press(moved.services, mc, '1')).end, true)
        assert.equal(moved.paid.length, 0)

        // Airtime switched off for this audience is unreachable even from an open session.
        const off = fakes({ settings: async () => ({ enabled: true, shopCodeRequired: false, labels: { ...named, hidden: { normal: ['airtime'], shop: [] } } }) })
        const stale: UssdState = { step: 'amount', network: 'MTN', product: 'airtime' }
        assert.match((await advance(ME, stale, '10', off.services)).message, /Nothing available/)
    }
    // Results checker: a shop sells it for Mobile Money; a member pays from the Capozy Wallet; nothing in stock shows nothing.
    {
        // Default names: Buy a package, Results checker (airtime has no default name, so it is off).
        const shopSale = fakes()
        const home = await start(ME, shopSale.services, { shopCode: 'AB12' })
        assert.match(home.message, /2\. Results checker/)
        const types = await press(shopSale.services, home, '2')
        assert.equal(types.state!.step, 'type')
        assert.match(types.message, /1\. WAEC\n2\. BECE\n0\. Back/)
        const qty = await press(shopSale.services, types, '2')
        assert.equal(qty.state!.step, 'qty')
        assert.match(qty.message, /1 to 10/)
        // Not a whole number, zero, too many: nothing moves forward.
        for (const bad of ['abc', '1.5', '11', '-1', '1000']) assert.equal((await press(shopSale.services, qty, bad)).state!.step, 'qty', bad)
        const who = await press(shopSale.services, qty, '3')
        const confirm = await press(shopSale.services, who, '1')
        assert.match(confirm.message, /3 x BECE/)
        assert.match(confirm.message, /Sent by SMS to: 0241234567/)
        assert.match(confirm.message, /GHS 60\.00/)
        assert.doesNotMatch(confirm.message, /Capozy Wallet/)
        // A voucher goes to any MTN, Telecel or AT number: another network is fine here.
        const other = await press(fakes().services, who, '2', '0201234567')
        assert.equal(other.state!.step, 'confirm')
        const end = await press(shopSale.services, confirm, '1')
        assert.equal(end.end, true)
        assert.deepEqual(shopSale.paid.map(p => [p.method, p.purchase.product, p.purchase.typeId, p.purchase.quantity, p.purchase.total, p.purchase.shop?.id]), [['momo', 'results', 't2', 3, 60, 's1']])
        // Back walks the steps in order.
        assert.equal((await press(shopSale.services, who, '0')).state!.step, 'qty')
        assert.equal((await press(shopSale.services, qty, '0')).state!.step, 'type')
        assert.equal((await press(shopSale.services, types, '0')).state!.step, 'home')
        // A type number that was not on the screen is refused.
        assert.equal((await press(shopSale.services, types, '5')).state!.step, 'type')

        // Nothing in stock: the caller is told, and nothing can be bought.
        const empty = fakes({ voucherTypes: async () => [] })
        const emptyHome = await press(empty.services, await start(ME, empty.services, { shopCode: 'AB12' }), '2')
        assert.match(emptyHome.message, /Nothing available/)
        assert.equal(emptyHome.state!.step, 'home')

        // A member buys from the Capozy Wallet.
        const member = fakes({ isMember: async () => true, voucherWallet: async () => ({ balance: 100, total: 20 }) })
        const mConfirm = await press(member.services, await start(ME, member.services), '2', '1', '1', '1')
        assert.match(mConfirm.message, /Paid from your Capozy Wallet/)
        const mEnd = await press(member.services, mConfirm, '1')
        assert.match(mEnd.message, /voucher will be sent/)
        assert.deepEqual(member.paid.map(p => [p.method, p.purchase.product, p.purchase.typeId, p.purchase.quantity, p.purchase.total, p.purchase.shop]), [['wallet', 'results', 't1', 1, 20, undefined]])
        // A wallet that cannot cover it, or none: nothing is charged and no Mobile Money is offered.
        for (const voucherWallet of [async () => ({ balance: 5, total: 20 }), async () => null]) {
            const poor = fakes({ isMember: async () => true, voucherWallet })
            const c = await press(poor.services, await start(ME, poor.services), '2', '1', '1', '1')
            const result = await press(poor.services, c, '1')
            assert.equal(result.end, true)
            assert.doesNotMatch(result.message, /Approve/)
            assert.equal(poor.paid.length, 0)
        }
        // No account and no shop (gate off): told to use a shop code, before any list.
        const guest = fakes()
        const guestEnd = await press(guest.services, await start(ME, guest.services), '2')
        assert.equal(guestEnd.end, true)
        assert.match(guestEnd.message, /shop code/)
        // A wallet price that moved since the confirm screen is not charged.
        const moved = fakes({ isMember: async () => true, voucherWallet: async () => ({ balance: 100, total: 25 }) })
        const mc = await press(moved.services, await start(ME, moved.services), '2', '1', '1', '1')
        assert.equal((await press(moved.services, mc, '1')).end, true)
        assert.equal(moved.paid.length, 0)
        // Switched off for this audience: an open session cannot reach it.
        const off = fakes({ settings: async () => ({ enabled: true, shopCodeRequired: false, labels: { ...DEFAULT_MENU_LABELS, hidden: { normal: ['results'], shop: [] } } }) })
        const stale: UssdState = { step: 'qty', product: 'results', typeId: 't1' }
        assert.match((await advance(ME, stale, '1', off.services)).message, /Nothing available/)
    }
    // AFA registration: typed input becomes exactly what the website form sends.
    {
        const asOf = new Date(2026, 11, 14)
        assert.deepEqual(parseName('  ama   mensah '), { ok: true, value: 'ama mensah' })
        for (const bad of ['Ama', 'A1 B', '<b>x</b> y', '', 'Ama Mensah'.repeat(12)]) assert.equal(parseName(bad).ok, false, bad)
        assert.deepEqual(parseGhanaCard('gha-123456789-0'), { ok: true, value: 'GHA-123456789-0' })
        assert.deepEqual(parseGhanaCard('GHA 1234567890'), { ok: true, value: 'GHA-123456789-0' })
        for (const bad of ['GHA-12345678-0', 'ABC-123456789-0', '123456789', '']) assert.equal(parseGhanaCard(bad).ok, false, bad)
        assert.deepEqual(parseDob('01021990', asOf), { ok: true, value: '1990-02-01' })
        assert.deepEqual(parseDob('01/02/1990', asOf), { ok: true, value: '1990-02-01' })
        for (const bad of ['31022000', '00012000', '1990', '01021890', 'abcdefgh']) assert.equal(parseDob(bad, asOf).ok, false, bad)
        assert.deepEqual(parseDob('15122008', asOf), { ok: false, reason: 'age' }) // 17 until tomorrow
        assert.equal(parseDob('14122008', asOf).ok, true) // 18 today
        assert.equal(parseLocation('Kumasi, Adum').ok, true)
        for (const bad of ['', 'x<script>', 'a'.repeat(101)]) assert.equal(parseLocation(bad).ok, false, bad)
        // What passes here also passes the website's own validator.
        const form = { fullName: 'Ama Mensah', idNumber: 'GHA-123456789-0', dob: '1990-02-01', region: 'Ashanti', location: 'Kumasi' }
        assert.deepEqual(validateAfaRegistration(toFormData(form, ME)), { ok: true })
    }
    // AFA registration flow: a shop sells it for Mobile Money, a member pays from the Capozy Wallet.
    {
        const type = async (services: UssdServices, from: Reply, ...inputs: string[]) => press(services, from, ...inputs)
        const shopSale = fakes()
        const home = await start(ME, shopSale.services, { shopCode: 'AB12' })
        assert.match(home.message, /3\. AFA registration/)
        const name = await type(shopSale.services, home, '3')
        assert.equal(name.state!.step, 'afaName')
        // Each step refuses bad input and stays put.
        assert.equal((await type(shopSale.services, name, 'Ama')).state!.step, 'afaName')
        const id = await type(shopSale.services, name, 'Ama Mensah')
        assert.equal(id.state!.step, 'afaId')
        assert.equal((await type(shopSale.services, id, '12345')).state!.step, 'afaId')
        const dob = await type(shopSale.services, id, 'GHA-123456789-0')
        assert.equal(dob.state!.step, 'afaDob')
        assert.equal((await type(shopSale.services, dob, '31022000')).state!.step, 'afaDob')
        const young = await type(shopSale.services, dob, `0101${new Date().getFullYear() - 5}`)
        assert.equal(young.state!.step, 'afaDob')
        assert.match(young.message, /18 or older/)
        const region = await type(shopSale.services, dob, '01021990')
        assert.equal(region.state!.step, 'afaRegion')
        assert.match(region.message, /1\. Greater Accra\n2\. Ashanti\n3\. Western\n4\. Eastern\n5\. Central\n6\. More/)
        // A region on the second page is picked by the number it was shown with.
        const page2 = await type(shopSale.services, region, '6')
        assert.match(page2.message, /1\. Northern/)
        assert.equal((await type(shopSale.services, page2, '0')).state!.step, 'afaRegion')
        const loc = await type(shopSale.services, region, '2')
        assert.equal(loc.state!.step, 'afaLoc')
        assert.equal((await type(shopSale.services, loc, '<b>')).state!.step, 'afaLoc')
        const who = await type(shopSale.services, loc, 'Adum, Kumasi')
        assert.equal(who.state!.step, 'who')
        const confirm = await type(shopSale.services, who, '1')
        assert.match(confirm.message, /AFA registration\nNumber: 0241234567\nTotal: GHS 30\.00/)
        assert.doesNotMatch(confirm.message, /GHA-|1990|Ama|Mensah|Capozy Wallet/) // the card number and birth date are never shown back
        const end = await type(shopSale.services, confirm, '1')
        assert.equal(end.end, true)
        assert.deepEqual(shopSale.paid.map(p => [p.method, p.purchase.product, p.purchase.total, p.purchase.shop?.id, p.purchase.afa]),
            [['momo', 'afa', 30, 's1', { fullName: 'Ama Mensah', idNumber: 'GHA-123456789-0', dob: '1990-02-01', region: 'Ashanti', location: 'Adum, Kumasi' }]])
        // Back walks the steps in order.
        assert.equal((await type(shopSale.services, who, '0')).state!.step, 'afaLoc')
        assert.equal((await type(shopSale.services, loc, '0')).state!.step, 'afaRegion')
        assert.equal((await type(shopSale.services, region, '0')).state!.step, 'afaDob')
        assert.equal((await type(shopSale.services, dob, '0')).state!.step, 'afaId')
        assert.equal((await type(shopSale.services, id, '0')).state!.step, 'afaName')
        assert.equal((await type(shopSale.services, name, '0')).state!.step, 'home')

        // Not available (off, no price, shop closed): nothing personal is asked for.
        const off = fakes({ afaAvailable: async () => false })
        const refused = await type(off.services, await start(ME, off.services, { shopCode: 'AB12' }), '3')
        assert.equal(refused.state!.step, 'home')
        assert.match(refused.message, /Nothing available/)

        // A member pays from the Capozy Wallet; a wallet that cannot cover it is not charged.
        const member = fakes({ isMember: async () => true, afaWallet: async () => ({ balance: 100, total: 30 }) })
        const m = await type(member.services, await start(ME, member.services), '3', 'Ama Mensah', 'GHA-123456789-0', '01021990', '2', 'Kumasi', '1')
        assert.match(m.message, /Paid from your Capozy Wallet/)
        const mEnd = await type(member.services, m, '1')
        assert.match(mEnd.message, /registration has been submitted/)
        assert.deepEqual(member.paid.map(p => [p.method, p.purchase.product, p.purchase.total, p.purchase.shop]), [['wallet', 'afa', 30, undefined]])
        for (const afaWallet of [async () => ({ balance: 5, total: 30 }), async () => null]) {
            const poor = fakes({ isMember: async () => true, afaWallet })
            const c = await type(poor.services, await start(ME, poor.services), '3', 'Ama Mensah', 'GHA-123456789-0', '01021990', '2', 'Kumasi', '1')
            const result = await type(poor.services, c, '1')
            assert.equal(result.end, true)
            assert.doesNotMatch(result.message, /Approve/)
            assert.equal(poor.paid.length, 0)
        }
        // No account and no shop (gate off): told to use a shop code before anything is asked.
        const guest = fakes()
        const guestEnd = await type(guest.services, await start(ME, guest.services), '3')
        assert.equal(guestEnd.end, true)
        assert.match(guestEnd.message, /shop code/)
    }
    // A first-time payer whose charge asked for a code can dial again and type it.
    {
        const sent: string[] = []
        let tries = 0
        const otp = fakes({
            hasPendingOtp: async () => true,
            submitOtp: async (_m, code) => { sent.push(code); return code === '123456' ? 'ok' : ++tries >= 2 ? 'locked' : 'wrong' },
        })
        const home = await start(ME, otp.services)
        assert.match(home.message, /4\. Enter code/)
        // The option only exists while a code is waiting.
        assert.doesNotMatch((await start(ME, fakes().services)).message, /Enter code/)
        const prompt = await press(otp.services, home, '4')
        assert.equal(prompt.state!.step, 'otp')
        assert.doesNotMatch(prompt.message, /PIN/i)
        // Anything that is not 4-8 digits never reaches Paystack.
        await press(otp.services, prompt, 'abc', '12', '1234567890')
        assert.deepEqual(sent, [])
        const wrong = await press(otp.services, prompt, '111111')
        assert.equal(wrong.state!.step, 'otp')
        const end = await press(otp.services, wrong, '123456')
        assert.equal(end.end, true)
        assert.match(end.message, /Approve the payment prompt/)
        assert.equal(otp.paid.length, 0) // entering a code never creates a payment itself
        const locked = await press(otp.services, wrong, '000000')
        assert.equal(locked.end, true)
        assert.match(locked.message, /Too many/)

        // A guest at the shop-code gate can still reach it, and only sees the hint while a code is waiting.
        const gated = { settings: async () => ({ enabled: true, shopCodeRequired: true, labels: DEFAULT_MENU_LABELS }) }
        const guestWith = fakes({ ...gated, hasPendingOtp: async () => true, submitOtp: async () => 'ok' })
        const gate = await start(ME, guestWith.services)
        assert.equal(gate.state!.step, 'code')
        assert.match(gate.message, /1 to enter a code/)
        const viaGate = await press(guestWith.services, gate, '1')
        assert.equal(viaGate.state!.step, 'otp')
        assert.equal((await press(guestWith.services, viaGate, '123456')).end, true)
        assert.doesNotMatch((await start(ME, fakes(gated).services)).message, /1 to enter a code/)
        // Back from the code screen must not open the member menu to a guest.
        const back = await press(guestWith.services, viaGate, '0')
        assert.equal(back.state!.step, 'code')
        assert.doesNotMatch(back.message, /Buy a package/)
        // Typing "1" at the shop-code screen with nothing waiting is just a bad code.
        assert.equal((await press(fakes(gated).services, await start(ME, fakes(gated).services), '1')).state!.step, 'code')
    }    // Resuming a payment screen returns to confirm and charges nothing by itself.
    {
        const { services, paid } = fakes()
        const saved: UssdState = { step: 'pay', network: 'MTN', packageId: 'p1', recipient: ME, total: 5, size: '1GB' }
        const reply = await press(services, await start(ME, services, { saved }), '1')
        assert.equal(reply.state!.step, 'confirm')
        assert.equal(paid.length, 0)
    }

    // Permitted wording: every fixed text, network, size and owner-typed shop name.
    assert.deepEqual(DATA_NETWORKS.map(n => networkName(DEFAULT_MENU_LABELS, 'data', n)), ['Yello', 'Red', 'ATShare', 'ATBigTym'])
    assert.deepEqual(['1GB', '20gb', '86mb+83.24 minutes '].map(sizeLabel), ['1Gg', '20Gg', '86Mg+83.24 mins'])
    assert.equal(shopLabel('MTN Data Bundles by Ama'), 'Yello by Ama')
    assert.equal(shopLabel('DATA'), TEXT.welcome)
    for (const name of ['AirtelTigo 5GB Deals', 'VodafoneDataHub', 'Telecel & AT-iShare BigTime GB']) {
        assert.doesNotMatch(shopLabel(name), FORBIDDEN, shopLabel(name))
    }
    for (const value of Object.values(TEXT)) {
        const text = typeof value === 'function' ? (value as (...a: unknown[]) => string)(...(value === TEXT.confirm ? ['Yello', '5GB', ME, 10] : value === TEXT.confirmVoucher ? ['2 x WAEC', ME, 10] : value === TEXT.confirmAfa ? [ME, 10] : [10, 20])) : value
        assert.doesNotMatch(text, FORBIDDEN, text)
    }
    {
        const { services } = fakes({ findShop: async () => ({ id: 's1', slug: 'shop', name: 'MTN Data Shop' }) })
        const home = await start(ME, services, { shopCode: 'AB12' })
        assert.doesNotMatch(home.message, FORBIDDEN, home.message)
    }

    // Admin menu names: defaults, shared names, limits and screen fit.
    {
        assert.equal(productName(DEFAULT_MENU_LABELS, 'data'), 'Buy a package')
        // Products the admin has not named are not on the menu; naming one puts it there.
        assert.deepEqual(visibleProducts(DEFAULT_MENU_LABELS, 'normal', ['data', 'airtime', 'results', 'afa']), ['data', 'results', 'afa'])
        assert.equal(productName(DEFAULT_MENU_LABELS, 'results'), 'Results checker')
        assert.equal(productName(DEFAULT_MENU_LABELS, 'afa'), 'AFA registration')
        const named = rowsToMenuLabels(true, [{ scope: 'airtime', network: '', label: 'Credit' }])
        assert.deepEqual(visibleProducts(named, 'normal', ['data', 'airtime', 'results']), ['data', 'airtime', 'results'])
        assert.equal(ADMIN_PRODUCT_NAMES.afa, 'AFA registration')
        assert.equal(ADMIN_PRODUCT_NAMES.results, 'Results checker (WAEC / BECE)')
        // Airtime has MTN, Telecel and one AT. It never lists iShare or BigTime.
        assert.deepEqual([...PRODUCT_NETWORKS.airtime], ['MTN', 'Telecel', 'AT'])
        assert.deepEqual([...PRODUCT_NETWORKS.data], ['MTN', 'Telecel', 'AT-iShare', 'AT-BigTime'])
        assert.deepEqual(PRODUCT_NETWORKS.airtime.map(n => networkName(DEFAULT_MENU_LABELS, 'airtime', n)), ['Yello', 'Red', 'AT'])
        const custom = rowsToMenuLabels(true, [
            { scope: 'data', network: '', label: 'Get a pack' },
            { scope: 'shared', network: 'MTN', label: 'Gold' },
            { scope: 'airtime', network: 'MTN', label: 'Sun' },
        ])
        assert.equal(productName(custom, 'data'), 'Get a pack')
        // Sharing on: every product uses the shared name. Off: the product's own name, else shared.
        assert.equal(networkName(custom, 'airtime', 'MTN'), 'Gold')
        const own = { ...custom, share: false }
        assert.equal(networkName(own, 'airtime', 'MTN'), 'Sun')
        assert.equal(networkName(own, 'data', 'MTN'), 'Gold')
        assert.equal(networkName(own, 'data', 'Telecel'), 'Red')
        // An empty or whitespace name falls back to the default.
        assert.equal(productName(rowsToMenuLabels(true, [{ scope: 'data', network: '', label: '   ' }]), 'data'), 'Buy a package')
        // A name over the limit is shortened on screen even if it is already stored.
        assert.equal(networkName(rowsToMenuLabels(true, [{ scope: 'shared', network: 'MTN', label: 'A'.repeat(40) }]), 'data', 'MTN').length, 10)

        assert.equal(nameProblem('Gold', 10), null)
        assert.ok(nameProblem('MTN', 10), 'real network name')
        assert.ok(nameProblem('Data pack', 16), 'forbidden word')
        assert.ok(nameProblem('Big pack 5GB', 16), 'GB size')
        assert.ok(nameProblem('Twelve chars', 10), 'too long')
        assert.ok(nameProblem('a\nb', 10), 'newline')
        assert.ok(nameProblem('50$', 10), 'dollar sign')

        assert.equal(menuLabelsProblem(DEFAULT_MENU_LABELS), null)
        // Names at the limit on every entry overflow a screen, and the save is refused.
        const huge = rowsToMenuLabels(true, [
            ...PRODUCTS.map((p, i) => ({ scope: p, network: '', label: `${'P'.repeat(15)}${i}` })),
            ...['MTN', 'Telecel', 'AT-iShare', 'AT-BigTime'].map((n, i) => ({ scope: 'shared', network: n, label: `${'N'.repeat(9)}${i}` })),
        ])
        assert.equal(menuLabelsProblem(huge), null, 'names at the limits fit the real budget')
        assert.match(menuLabelsProblem(huge, 100) ?? '', /too long/)
        // Two entries with one name are refused.
        assert.match(menuLabelsProblem(rowsToMenuLabels(true, [{ scope: 'shared', network: 'MTN', label: 'Red' }])) ?? '', /same name/)
        // Shop names use the admin's network name, and the shop screen carries it.
        assert.equal(shopLabel('MTN Deals', custom), 'Gold Deals')
    }
    // Hiding a product: separate switches for the main menu and for shop menus.
    {
        const hide = (normal: string[], shop: string[]) => fakes({
            settings: async () => ({ enabled: true, shopCodeRequired: false, labels: rowsToMenuLabels(true, [], { normal, shop }) }),
        }).services

        // Visible by default, and the home screen numbers what is shown.
        assert.deepEqual(parseHidden(''), [])
        assert.deepEqual(parseHidden(' afa , data ,nope'), ['data', 'afa'])
        assert.deepEqual(parseHidden(['airtime', 'bogus']), ['airtime'])
        assert.equal(serializeHidden(['afa', 'data']), 'data,afa')
        const open = await start(ME, fakes().services)
        assert.match(open.message, /1\. Buy a package/)
        assert.deepEqual(open.state!.options, { '1': 'data', '2': 'results', '3': 'afa' })

        // Hidden on the main menu only: the main menu has nothing to offer, a shop menu still works.
        const mainOff = hide(['data', 'results', 'afa'], [])
        assert.equal((await start(ME, mainOff)).end, true)
        const shopHome = await start(ME, mainOff, { shopCode: 'AB12' })
        assert.equal(shopHome.end, false)
        assert.match(shopHome.message, /1\. Buy a package/)

        // Hidden on shop menus only: the reverse.
        const shopOff = hide([], ['data', 'results', 'afa'])
        assert.equal((await start(ME, shopOff, { shopCode: 'AB12' })).end, true)
        assert.equal((await start(ME, shopOff)).end, false)

        // Switched off while a caller is already inside: the next key press cannot continue.
        const inside = await start(ME, fakes().services)
        const network = await advance(ME, inside.state!, '1', fakes().services)
        assert.equal(network.state!.step, 'network')
        const afterHide = await advance(ME, network.state!, '1', mainOff)
        assert.equal(afterHide.end, true, 'a hidden product cannot be reached from an open session')

        // A saved session on a hidden product does not resume into it, and charges nothing.
        {
            const { services, paid } = fakes({ settings: mainOff.settings })
            const saved: UssdState = { step: 'pay', network: 'MTN', packageId: 'p1', recipient: ME, total: 5, size: '1GB' }
            const resumed = await advance(ME, (await start(ME, services, { saved })).state!, '1', services)
            assert.equal(resumed.end, true)
            assert.equal(paid.length, 0)
        }

        // A home pick the caller was never shown is refused.
        const home = await start(ME, fakes().services)
        const bad = await advance(ME, { ...home.state!, options: {} }, '1', fakes().services)
        assert.equal(bad.state!.step, 'home')
        assert.match(bad.message, /Invalid choice/)
    }
    // Uzo's wire format.
    const parsed =parseUzoRequest({ sessionID: '123', msisdn: '+233241234567', ussdServiceOp: '1', ussdString: '*426*153*AB12#', code: '*426*153#', network: '01' })
    assert.deepEqual([parsed?.kind, parsed?.msisdn, parsed?.shopCode], ['start', ME, 'AB12'])
    assert.equal(parseUzoRequest({ sessionID: '123', msisdn: '+233241234567', ussdServiceOp: '30' })?.kind, 'end')
    assert.equal(parseUzoRequest({ sessionID: '123', msisdn: 'nope', ussdServiceOp: '1' }), null)
    assert.equal(uzoReply('x', false).ussdServiceOp, 2)
    assert.equal(uzoReply('x', true).ussdServiceOp, 17)

    // Special MTN Mashup never goes on the USSD menu.
    assert.deepEqual([{ category: 'data' }, { category: null }, { category: 'mtn_mashup' }, null].map(isUssdPackage), [true, true, false, false])

    // Mobile Money takes the dialler's role price, never more than the public price.
    {
        const earn = { recruiterId: 'r', subUserId: 's', amount: 1 }
        assert.deepEqual(pickMomoPrice(10, null), { base: 10, role: 'customer', recruiter: null })
        assert.equal(pickMomoPrice(10, { base: 8, role: 'agent', recruiter: null }).base, 8)
        assert.deepEqual(pickMomoPrice(10, { base: 9, role: 'subagent', recruiter: earn }).recruiter, earn)
        assert.deepEqual(pickMomoPrice(10, { base: 12, role: 'subagent', recruiter: earn }), { base: 10, role: 'customer', recruiter: null })
    }

    // The URL secret fails closed.
    const secret = 'a'.repeat(32)
    assert.equal(isValidUssdSecret(secret, secret), true)
    assert.equal(isValidUssdSecret('b'.repeat(32), secret), false)
    assert.equal(isValidUssdSecret('', ''), false)
    assert.equal(isValidUssdSecret('short', 'short'), false)

    console.log('USSD flow: all checks passed')
}

main().catch(e => { console.error(e); process.exit(1) })

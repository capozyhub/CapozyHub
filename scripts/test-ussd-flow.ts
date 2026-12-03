/**
 * Guard test for the Uzo USSD flow: the menus run against fake services.
 * Run: npx tsx scripts/test-ussd-flow.ts
 */
import assert from 'node:assert/strict'
import { advance, start, type Purchase, type UssdServices, type UssdState, type Reply } from '../lib/ussd/engine'
import { isValidUssdSecret, parseUzoRequest, uzoReply } from '../lib/ussd/uzo'
import { hashPin, isWeakPin, verifyPin } from '../lib/ussd/pin'
import { pickMomoPrice } from '../lib/ussd/pricing'
import { TEXT, networkLabel, shopLabel, sizeLabel } from '../lib/ussd/labels'
import { DATA_NETWORKS } from '../lib/network-stock'

/** Words Uzo does not permit on screen. */
const FORBIDDEN = /MTN|Telecel|Voda|Airtel|Tigo|iShare|BigTime|\bAT-|data|bundle|\d\s*[GM]B\b|\bGB\b|GH₵/i

const ME = '0241234567' // an MTN prefix
const bundles = Array.from({ length: 7 }, (_, i) => ({ id: `p${i + 1}`, size: `${i + 1}GB`, price: (i + 1) * 5 }))

function fakes(over: Partial<UssdServices> = {}) {
    const paid: Array<{ method: string; purchase: Purchase }> = []
    let claimed = false
    const services: UssdServices = {
        settings: async () => ({ enabled: true, shopCodeRequired: false }),
        isMember: async () => false,
        findShop: async code => (code === 'AB12' ? { id: 's1', slug: 'shop', name: 'Ama Shop' } : null),
        listBundles: async () => bundles,
        quote: async (_m, id) => ({ size: bundles.find(b => b.id === id)!.size, total: bundles.find(b => b.id === id)!.price }),
        isBlacklisted: async () => false,
        wallet: async () => null,
        checkPin: async (_m, pin) => (pin === '2580' ? 'ok' : 'wrong'),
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
    // Wallet needs the right PIN, and one session pays once.
    {
        const { services, paid } = fakes({ wallet: async () => ({ balance: 100, hasPin: true, total: 4 }) })
        const pin = await press(services, await start(ME, services), '1', '1', '1', '1', '1', '2')
        assert.equal(pin.state!.step, 'pin')
        const wrong = await press(services, pin, '1111')
        assert.equal(paid.length, 0)
        await press(services, wrong, '2580')
        await press(services, wrong, '2580') // replayed key press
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
    // No PIN set, or too little balance: no wallet debit.
    for (const wallet of [{ balance: 100, hasPin: false, total: 4 }, { balance: 1, hasPin: true, total: 4 }]) {
        const { services, paid } = fakes({ wallet: async () => wallet })
        const reply = await press(services, await start(ME, services), '1', '1', '1', '1', '1', '2')
        assert.equal(reply.state!.step, 'pay')
        assert.equal(paid.length, 0)
    }
    // A shop sale never offers the wallet.
    {
        const { services, paid } = fakes({ wallet: async () => ({ balance: 100, hasPin: true, total: 4 }) })
        const end = await press(services, await start(ME, services, { shopCode: 'AB12' }), '1', '1', '1', '1', '1')
        assert.equal(end.end, true)
        assert.equal(paid[0].method, 'momo')
        assert.equal(paid[0].purchase.shop?.id, 's1')
    }
    // Storefront mode: a guest only gets in with a shop code.
    {
        const { services } = fakes({ settings: async () => ({ enabled: true, shopCodeRequired: true }) })
        const gate = await start(ME, services)
        assert.equal(gate.state!.step, 'code')
        assert.equal((await press(services, gate, 'ZZ99')).state!.step, 'code')
        assert.equal((await press(services, gate, 'AB12')).state!.shop?.id, 's1')
    }
    // Switched off means off.
    {
        const { services } = fakes({ settings: async () => ({ enabled: false, shopCodeRequired: false }) })
        assert.equal((await start(ME, services)).end, true)
    }
    // Resuming a payment screen returns to confirm and charges nothing by itself.
    {
        const { services, paid } = fakes()
        const saved: UssdState = { step: 'pin', network: 'MTN', packageId: 'p1', recipient: ME, total: 5, size: '1GB' }
        const reply = await press(services, await start(ME, services, { saved }), '1')
        assert.equal(reply.state!.step, 'confirm')
        assert.equal(paid.length, 0)
    }

    // Permitted wording: every fixed text, network, size and owner-typed shop name.
    assert.deepEqual(DATA_NETWORKS.map(networkLabel), ['Yello', 'Red', 'ATShare', 'ATBigTym'])
    assert.deepEqual(['1GB', '20gb', '86mb+83.24 minutes '].map(sizeLabel), ['1Gg', '20Gg', '86Mg+83.24 mins'])
    assert.equal(shopLabel('MTN Data Bundles by Ama'), 'Yello by Ama')
    assert.equal(shopLabel('DATA'), TEXT.welcome)
    for (const name of ['AirtelTigo 5GB Deals', 'VodafoneDataHub', 'Telecel & AT-iShare BigTime GB']) {
        assert.doesNotMatch(shopLabel(name), FORBIDDEN, shopLabel(name))
    }
    for (const value of Object.values(TEXT)) {
        const text = typeof value === 'function' ? (value as (...a: unknown[]) => string)(...(value === TEXT.confirm ? ['MTN', '5GB', ME, 10] : [10, 20])) : value
        assert.doesNotMatch(text, FORBIDDEN, text)
    }
    {
        const { services } = fakes({ findShop: async () => ({ id: 's1', slug: 'shop', name: 'MTN Data Shop' }) })
        const home = await start(ME, services, { shopCode: 'AB12' })
        assert.doesNotMatch(home.message, FORBIDDEN, home.message)
    }

    // Uzo's wire format.
    const parsed = parseUzoRequest({ sessionID: '123', msisdn: '+233241234567', ussdServiceOp: '1', ussdString: '*426*153*AB12#', code: '*426*153#', network: '01' })
    assert.deepEqual([parsed?.kind, parsed?.msisdn, parsed?.shopCode], ['start', ME, 'AB12'])
    assert.equal(parseUzoRequest({ sessionID: '123', msisdn: '+233241234567', ussdServiceOp: '30' })?.kind, 'end')
    assert.equal(parseUzoRequest({ sessionID: '123', msisdn: 'nope', ussdServiceOp: '1' }), null)
    assert.equal(uzoReply('x', false).ussdServiceOp, 2)
    assert.equal(uzoReply('x', true).ussdServiceOp, 17)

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

    assert.equal(verifyPin('2580', hashPin('2580')), true)
    assert.equal(verifyPin('2581', hashPin('2580')), false)
    assert.deepEqual(['1111', '1234', '4321', '2580'].map(isWeakPin), [true, true, true, false])

    console.log('USSD flow: all checks passed')
}

main().catch(e => { console.error(e); process.exit(1) })

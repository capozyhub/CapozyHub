/**
 * The USSD menus. Knows nothing about the gateway or the database: both are passed in, so the
 * whole flow can be run in a test (scripts/test-ussd-flow.ts).
 *
 * Steps: [resume] -> [code] -> home -> network -> bundles -> who -> [phone] -> confirm
 *        -> [pay]
 */
import { checkRecipientNetwork, validateGhanaianPhone } from '@/lib/phone-validation'
import { TEXT, amountLabel, shopLabel, sizeLabel } from './labels'
import { AFA_REGIONS, parseDob, parseGhanaCard, parseLocation, parseName, type AfaForm } from './afa-input'
import { PRODUCT_NETWORKS, networkName, productName, visibleProducts, type Audience, type MenuLabels, type Product } from './menu-labels'

export const PAGE_SIZE = 5

/** The products this menu can sell today. A product is listed only when it is here AND not hidden. */
export const MENU_PRODUCTS: readonly Product[] = ['data', 'airtime', 'results', 'afa']

/** The products a caller can buy with the steps below. */
export type SellProduct = 'data' | 'airtime' | 'results' | 'afa'

const audienceOf = (shop?: ShopRef): Audience => (shop ? 'shop' : 'normal')

/** Every step past the home screen belongs to the product the caller picked (data when none is saved). */
const PRODUCT_STEPS: readonly Step[] = ['network', 'amount', 'type', 'qty', 'afaName', 'afaId', 'afaDob', 'afaRegion', 'afaLoc', 'bundles', 'who', 'phone', 'confirm', 'pay']
const productIsOff = (labels: MenuLabels, product: SellProduct | undefined, shop?: ShopRef) =>
    !visibleProducts(labels, audienceOf(shop), MENU_PRODUCTS).includes(product ?? 'data')

export type Step = 'resume' | 'code' | 'home' | 'network' | 'amount' | 'type' | 'qty' | 'afaName' | 'afaId' | 'afaDob' | 'afaRegion' | 'afaLoc' | 'bundles' | 'who' | 'phone' | 'confirm' | 'pay' | 'otp'

export interface ShopRef { id: string; slug: string; name: string }
export interface Bundle { id: string; size: string; price: number }

export interface UssdState {
    step: Step
    shop?: ShopRef
    /** What the caller is buying. Missing on older saved states, which were all data. */
    product?: SellProduct
    network?: string
    /** Airtime: the amount the caller types, in cedis. */
    amount?: number
    /** Results checker: the voucher type picked and how many. */
    typeId?: string
    quantity?: number
    /** AFA registration: what the caller has typed so far. Never resumed, and cleared when the session ends. */
    afa?: Partial<AfaForm>
    page?: number
    /** Option number -> package id (or voucher type id), saved when the page was rendered. */
    options?: Record<string, string>
    packageId?: string
    size?: string
    recipient?: string
    /** The total shown on the confirm screen. A different total is never charged. */
    total?: number
    /** The member price quoted on the wallet option. */
    walletTotal?: number
    /** The interrupted state offered on the resume screen. */
    saved?: UssdState
}

export interface Quote { size: string; total: number }
/** `total` is what this account's wallet would be charged. */
export interface Wallet { balance: number; total: number }
export type Purchase = {
    product: SellProduct
    /** Empty for airtime, which has no package. */
    packageId: string
    network: string
    recipient: string
    total: number
    shop?: ShopRef
    /** Airtime: what the recipient receives. */
    amount?: number
    /** Results checker: the voucher type and how many. */
    typeId?: string
    quantity?: number
    /** AFA registration: the full form. */
    afa?: AfaForm
}

/** A voucher type the caller can buy now. The name is the admin's own. */
export interface VoucherType { id: string; name: string }

export interface UssdServices {
    /** The master switch, the guest storefront switch, and the names the admin gave the menus. */
    settings(): Promise<{ enabled: boolean; shopCodeRequired: boolean; labels: MenuLabels }>
    isMember(msisdn: string): Promise<boolean>
    findShop(code: string, msisdn: string): Promise<ShopRef | null>
    /** Whether a shop is still approved, active and open on USSD (it may have closed since a session began). */
    shopOpen(shop: ShopRef): Promise<boolean>
    listBundles(msisdn: string, network: string, shop?: ShopRef): Promise<Bundle[]>
    /** The server's price for exactly this purchase, or null when it cannot be sold. */
    quote(msisdn: string, packageId: string, recipient: string, shop?: ShopRef): Promise<Quote | null>
    /** The airtime amounts allowed on this network, or null when airtime is off there. */
    airtimeLimits(msisdn: string, network: string, shop?: ShopRef): Promise<{ min: number; max: number } | null>
    /** The server's price for this airtime (the recipient gets exactly mount), or null when it cannot be sold. */
    quoteAirtime(msisdn: string, network: string, amount: number, recipient: string, shop?: ShopRef): Promise<Quote | null>
    /** The dialler's wallet for this airtime, or null when no account of theirs can pay here. */
    airtimeWallet(msisdn: string, network: string, amount: number): Promise<Wallet | null>
    /** Results checker: the voucher types in stock, or an empty list. Empty also when it is switched off. */
    voucherTypes(msisdn: string, shop?: ShopRef): Promise<VoucherType[]>
    /** The most vouchers one order may hold, or null when results checker is off for this caller. */
    voucherMax(shop?: ShopRef): Promise<number | null>
    /** The server's price for this order (size reads "2 x WAEC"), or null when it cannot be sold. */
    quoteVoucher(msisdn: string, typeId: string, quantity: number, recipient: string, shop?: ShopRef): Promise<Quote | null>
    /** The dialler's wallet for this order, or null when no account of theirs can pay here. */
    voucherWallet(msisdn: string, typeId: string, quantity: number): Promise<Wallet | null>
    /** AFA registration: whether this caller can register now (switched on, priced, shop open). */
    afaAvailable(msisdn: string, shop?: ShopRef): Promise<boolean>
    /** The server's price for this registration, validated like the website's, or null when it cannot be sold. */
    quoteAfa(msisdn: string, form: AfaForm, phone: string, shop?: ShopRef): Promise<Quote | null>
    /** The dialler's wallet for a registration, or null when no account of theirs can pay here. */
    afaWallet(msisdn: string): Promise<Wallet | null>
    isBlacklisted(phone: string): Promise<boolean>
    /** The dialler's wallet for this package, or null when no account of theirs can pay here. */
    wallet(msisdn: string, packageId: string): Promise<Wallet | null>
    payMomo(msisdn: string, purchase: Purchase): Promise<{ ok: boolean; message?: string }>
    payWallet(msisdn: string, purchase: Purchase): Promise<{ ok: boolean; message?: string }>
    /** Whether this number has a Mobile Money charge waiting for the code Paystack asked for. */
    hasPendingOtp(msisdn: string): Promise<boolean>
    /** Sends the code the payer typed for their waiting charge. The code is never stored or logged. */
    submitOtp(msisdn: string, otp: string): Promise<'ok' | 'wrong' | 'locked' | 'expired'>
    /** True for the first caller only: one session can submit one payment. */
    claimSubmit(): Promise<boolean>
}

export type Reply = { message: string; end: boolean; state?: UssdState }

const ask = (message: string, state: UssdState): Reply => ({ message, end: false, state })
const done = (message: string): Reply => ({ message, end: true })

const lines = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join('\n')

/** The wallet is only offered when it can cover the price. */
const usableWallet = (wallet: Wallet | null): Wallet | null => (wallet && wallet.balance >= wallet.total ? wallet : null)

// â”€â”€ Screens â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** The home screen. Looks up whether this number has a payment waiting for its code. */
async function home(msisdn: string, services: UssdServices, labels: MenuLabels, shop?: ShopRef, notice?: string): Promise<Reply> {
    return homeScreen(labels, shop, notice, await services.hasPendingOtp(msisdn))
}

function homeScreen(labels: MenuLabels, shop?: ShopRef, notice?: string, otp = false): Reply {
    const products = visibleProducts(labels, audienceOf(shop), MENU_PRODUCTS)
    // Everything switched off for this audience: there is nothing to offer.
    if (products.length === 0 && !otp) return done(TEXT.unavailable)
    // The number -> product map is saved with the screen, like the bundle list, so a pick means
    // what the caller saw. It is checked against the settings again when the pick arrives.
    const options: Record<string, string> = {}
    const rows = products.map((p, i) => {
        options[String(i + 1)] = p
        return `${i + 1}. ${productName(labels, p)}`
    })
    if (otp) {
        options[String(products.length + 1)] = 'otp'
        rows.push(`${products.length + 1}. ${TEXT.enterCodeOption}`)
    }
    return ask(
        lines(notice, shop ? shopLabel(shop.name, labels) : TEXT.welcome, ...rows, TEXT.exit),
        { step: 'home', shop, options },
    )
}

function networkScreen(labels: MenuLabels, product: SellProduct, shop?: ShopRef, notice?: string): Reply {
    return ask(
        lines(notice, TEXT.chooseNetwork, ...PRODUCT_NETWORKS[product].map((n, i) => `${i + 1}. ${networkName(labels, product, n)}`), TEXT.back),
        { step: 'network', shop, product },
    )
}

/** Asks for the airtime amount, showing what this network allows. */
async function amountScreen(msisdn: string, state: UssdState, services: UssdServices, labels: MenuLabels): Promise<Reply> {
    const limits = await services.airtimeLimits(msisdn, state.network!, state.shop)
    if (!limits) return networkScreen(labels, 'airtime', state.shop, TEXT.nothingHere)
    return ask(TEXT.enterAmount(limits.min, limits.max), { ...state, step: 'amount' })
}

/** Results checker: the voucher types in stock. The number -> type map is saved with the screen. */
async function typeScreen(msisdn: string, state: UssdState, services: UssdServices, labels: MenuLabels, notice?: string): Promise<Reply> {
    const types = (await services.voucherTypes(msisdn, state.shop)).slice(0, 9)
    if (types.length === 0) return home(msisdn, services, labels, state.shop, TEXT.nothingHere)
    const options: Record<string, string> = {}
    const rows = types.map((t, i) => {
        options[String(i + 1)] = t.id
        return `${i + 1}. ${t.name}`
    })
    return ask(lines(notice, TEXT.chooseBundle, ...rows, TEXT.back), { step: 'type', shop: state.shop, product: 'results', options })
}

async function qtyScreen(msisdn: string, state: UssdState, services: UssdServices, labels: MenuLabels, notice?: string): Promise<Reply> {
    const max = await services.voucherMax(state.shop)
    if (!max) return home(msisdn, services, labels, state.shop, TEXT.nothingHere)
    return ask(lines(notice, TEXT.enterQuantity(max)), { ...state, step: 'qty' })
}

/** AFA registration: the region list, a page at a time. The number -> region map is saved with the screen. */
function regionScreen(state: UssdState, notice?: string): Reply {
    const pages = Math.ceil(AFA_REGIONS.length / PAGE_SIZE)
    const page = Math.min(Math.max(state.page ?? 0, 0), pages - 1)
    const slice = AFA_REGIONS.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
    const options: Record<string, string> = {}
    const rows = slice.map((r, i) => {
        options[String(i + 1)] = r
        return `${i + 1}. ${r}`
    })
    if (page + 1 < pages) {
        options[String(slice.length + 1)] = 'more'
        rows.push(`${slice.length + 1}. ${TEXT.more}`)
    }
    return ask(lines(notice, TEXT.chooseRegion, ...rows, TEXT.back), { ...state, step: 'afaRegion', page, options })
}

async function bundleScreen(msisdn: string, state: UssdState, services: UssdServices, labels: MenuLabels, notice?: string): Promise<Reply> {
    const bundles = await services.listBundles(msisdn, state.network!, state.shop)
    if (bundles.length === 0) return networkScreen(labels, state.product ?? 'data', state.shop, TEXT.nothingHere)

    const pages = Math.ceil(bundles.length / PAGE_SIZE)
    const page = Math.min(Math.max(state.page ?? 0, 0), pages - 1)
    const slice = bundles.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

    const options: Record<string, string> = {}
    const rows = slice.map((b, i) => {
        options[String(i + 1)] = b.id
        return `${i + 1}. ${sizeLabel(b.size)} - ${amountLabel(b.price)}`
    })
    if (page + 1 < pages) {
        options[String(slice.length + 1)] = 'more'
        rows.push(`${slice.length + 1}. ${TEXT.more}`)
    }

    return ask(
        lines(notice, TEXT.chooseBundle, ...rows, TEXT.back),
        { step: 'bundles', shop: state.shop, network: state.network, page, options },
    )
}

function whoScreen(msisdn: string, state: UssdState, notice?: string): Reply {
    return ask(
        lines(notice, TEXT.who, `1. ${TEXT.self} (${msisdn})`, `2. ${TEXT.other}`, TEXT.back),
        { ...state, step: 'who', recipient: undefined, total: undefined },
    )
}

function confirmScreen(labels: MenuLabels, state: UssdState, notice?: string): Reply {
    return ask(
        lines(
            notice,
            state.product === 'afa'
                ? TEXT.confirmAfa(state.recipient!, state.total!)
                : state.product === 'results'
                ? TEXT.confirmVoucher(state.size!, state.recipient!, state.total!)
                : TEXT.confirm(networkName(labels, state.product ?? 'data', state.network!), state.size!, state.recipient!, state.total!),
            state.product && state.product !== 'data' && !state.shop && TEXT.fromWallet,
            TEXT.confirmOptions,
        ),
        { ...state, step: 'confirm' },
    )
}

function payScreen(state: UssdState, wallet: Wallet | null, notice?: string): Reply {
    return ask(
        lines(notice, TEXT.howToPay(state.total!), wallet && TEXT.walletOption(wallet.total, wallet.balance), TEXT.payCancel),
        { ...state, step: 'pay', walletTotal: undefined },
    )
}

/** Re-draw the screen a saved state was on, without treating anything as input. */
async function redraw(msisdn: string, state: UssdState, services: UssdServices, labels: MenuLabels): Promise<Reply> {
    switch (state.step) {
        case 'bundles': return bundleScreen(msisdn, state, services, labels)
        case 'amount': return amountScreen(msisdn, state, services, labels)
        case 'type': return typeScreen(msisdn, state, services, labels)
        case 'qty': return qtyScreen(msisdn, state, services, labels)
        case 'who': return whoScreen(msisdn, state)
        case 'phone': return ask(TEXT.enterPhone, state)
        // A resumed payment goes back to confirm with a fresh price, never straight to payment.
        case 'confirm':
        case 'pay':
            return quoteAndConfirm(msisdn, state, state.recipient!, services, labels)
        default: return home(msisdn, services, labels, state.shop)
    }
}

/** The server's price for what this state is buying, whichever product it is. */
const quoteFor = (msisdn: string, state: UssdState, recipient: string, services: UssdServices) =>
    state.product === 'airtime'
        ? services.quoteAirtime(msisdn, state.network!, state.amount!, recipient, state.shop)
        : state.product === 'afa'
            ? services.quoteAfa(msisdn, state.afa as AfaForm, recipient, state.shop)
        : state.product === 'results'
            ? services.quoteVoucher(msisdn, state.typeId!, state.quantity!, recipient, state.shop)
            : services.quote(msisdn, state.packageId!, recipient, state.shop)

/** The dialler's wallet for the product in this state (everything but data, which has its own check). */
const walletFor = (msisdn: string, state: UssdState, services: UssdServices) =>
    state.product === 'afa'
        ? services.afaWallet(msisdn)
        : state.product === 'results'
        ? services.voucherWallet(msisdn, state.typeId!, state.quantity!)
        : services.airtimeWallet(msisdn, state.network!, state.amount!)

/** Back to where the caller chose this product, with a notice. */
const startOver = (msisdn: string, state: UssdState, services: UssdServices, labels: MenuLabels, notice: string) =>
    state.product === 'results' || state.product === 'afa'
        ? home(msisdn, services, labels, state.shop, notice)
        : Promise.resolve(networkScreen(labels, state.product ?? 'data', state.shop, notice))

async function quoteAndConfirm(msisdn: string, state: UssdState, recipient: string, services: UssdServices, labels: MenuLabels): Promise<Reply> {
    const quote = await quoteFor(msisdn, state, recipient, services)
    if (!quote) return startOver(msisdn, state, services, labels, TEXT.nothingHere)
    return confirmScreen(labels, { ...state, recipient, size: quote.size, total: quote.total })
}

async function acceptRecipient(msisdn: string, state: UssdState, recipient: string, services: UssdServices, labels: MenuLabels): Promise<Reply> {
    const retry = (message: string) => ask(message, { ...state, step: 'phone' as const })
    // A voucher is sent by SMS and a registration is for a person: neither is tied to a network.
    if (state.product !== 'results' && state.product !== 'afa' &&!checkRecipientNetwork(recipient, state.network!).ok) return retry(TEXT.wrongNetwork)
    if (await services.isBlacklisted(recipient)) return retry(TEXT.blockedPhone)
    return quoteAndConfirm(msisdn, state, recipient, services, labels)
}

async function submit(msisdn: string, state: UssdState, services: UssdServices, method: 'momo' | 'wallet'): Promise<Reply> {
    // Checked at the moment of payment: the list may have changed since the number was entered.
    if (await services.isBlacklisted(state.recipient!)) return done(TEXT.unavailable)
    if (!(await services.claimSubmit())) return done(TEXT.alreadyDone)
    const purchase: Purchase = {
        product: state.product ?? 'data',
        amount: state.amount,
        typeId: state.typeId,
        quantity: state.quantity,
        afa: state.product === 'afa' ? (state.afa as AfaForm) : undefined,
        packageId: state.packageId ?? '',
        network: state.network ?? '',
        recipient: state.recipient!,
        total: method === 'wallet' ? state.walletTotal! : state.total!,
        shop: state.shop,
    }
    if (method === 'momo') {
        const result = await services.payMomo(msisdn, purchase)
        return done(result.ok ? TEXT.momoSent : result.message ?? TEXT.error)
    }
    const result = await services.payWallet(msisdn, purchase)
    return done(result.ok ? (purchase.product === 'results' ? TEXT.voucherPaid : purchase.product === 'afa' ? TEXT.afaPaid : TEXT.walletPaid) : result.message ?? TEXT.error)
}

/** Ask for a shop code. A number with a payment waiting for its code may type 1 to enter it. */
async function codeScreen(msisdn: string, services: UssdServices): Promise<Reply> {
    return ask((await services.hasPendingOtp(msisdn)) ? TEXT.enterShopCodeOrCode : TEXT.enterShopCode, { step: 'code' })
}

// â”€â”€ Entry points â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** A new dial. `shopCode` is anything dialled after the base code (*426*153*CODE#). */
export async function start(
    msisdn: string,
    services: UssdServices,
    opts: { shopCode?: string; saved?: UssdState | null } = {},
): Promise<Reply> {
    const { enabled, shopCodeRequired, labels } = await services.settings()
    if (!enabled) return done(TEXT.unavailable)

    if (opts.shopCode) {
        const shop = await services.findShop(opts.shopCode, msisdn)
        return shop ? home(msisdn, services, labels, shop) : ask(TEXT.badShopCode, { step: 'code' })
    }
    if (opts.saved) return ask(TEXT.resume, { step: 'resume', saved: opts.saved })
    if (shopCodeRequired && !(await services.isMember(msisdn))) return codeScreen(msisdn, services)
    return home(msisdn, services, labels)
}

/** One key press in an open session. */
export async function advance(msisdn: string, state: UssdState, input: string, services: UssdServices): Promise<Reply> {
    const { enabled, shopCodeRequired, labels } = await services.settings()
    if (!enabled) return done(TEXT.unavailable)

    const choice = input.trim()

    // A product switched off since this session began (or a saved session resumed after) is not
    // reachable: every step past the home screen belongs to data, so send them home.
    if (PRODUCT_STEPS.includes(state.step) && productIsOff(labels, state.product, state.shop)) {
        return home(msisdn, services, labels, state.shop, TEXT.nothingHere)
    }

    // The storefront gate: with it on, a non-member only ever sees a shop's menu.
    if (!state.shop && !['code', 'resume', 'otp'].includes(state.step) && shopCodeRequired && !(await services.isMember(msisdn))) {
        return codeScreen(msisdn, services)
    }

    switch (state.step) {
        case 'resume': {
            if (choice === '2') return start(msisdn, services)
            if (choice !== '1' || !state.saved) return ask(lines(TEXT.invalid, TEXT.resume), state)
            const saved = state.saved
            if (!saved.shop && shopCodeRequired && !(await services.isMember(msisdn))) return start(msisdn, services)
            // A saved shop session is only resumed while the shop is still open.
            if (saved.shop && !(await services.shopOpen(saved.shop))) return start(msisdn, services)
            // The product may have been switched off since the session was interrupted.
            if (PRODUCT_STEPS.includes(saved.step) && productIsOff(labels, saved.product, saved.shop)) return home(msisdn, services, labels, saved.shop, TEXT.nothingHere)
            return redraw(msisdn, saved, services, labels)
        }

        case 'code': {
            if (choice === '0') return done(TEXT.goodbye)
            // Only offered (and only answered) while this number has a payment waiting for its code.
            if (choice === '1' && (await services.hasPendingOtp(msisdn))) return ask(TEXT.enterOtp, { step: 'otp' })
            const shop = await services.findShop(choice, msisdn)
            return shop ? home(msisdn, services, labels, shop) : ask(TEXT.badShopCode, state)
        }

        case 'home': {
            if (choice === '0') return done(TEXT.goodbye)
            if (state.options?.[choice] === 'otp') return ask(TEXT.enterOtp, { step: 'otp', shop: state.shop })
            // A home screen saved before the menu was numbered by product has no map: it only ever had "1".
            const product = (state.options ? state.options[choice] : choice === '1' ? 'data' : undefined) as Product | undefined
            // Only a product that is still on the menu can be opened.
            if (!product || !visibleProducts(labels, audienceOf(state.shop), MENU_PRODUCTS).includes(product)) {
                return home(msisdn, services, labels, state.shop, TEXT.invalid)
            }
            if (product === 'results') {
                // A direct sale is paid from a wallet, so say so now to a caller with no account.
                if (!state.shop && !(await services.isMember(msisdn))) return done(TEXT.needsWallet)
                return typeScreen(msisdn, { step: 'type', shop: state.shop, product: 'results' }, services, labels)
            }
            if (product === 'afa') {
                if (!state.shop && !(await services.isMember(msisdn))) return done(TEXT.needsWallet)
                // Priced and switched on before anything personal is asked for.
                if (!(await services.afaAvailable(msisdn, state.shop))) return home(msisdn, services, labels, state.shop, TEXT.nothingHere)
                return ask(TEXT.afaName, { step: 'afaName', shop: state.shop, product: 'afa', afa: {} })
            }
            return networkScreen(labels, product as SellProduct, state.shop)
        }

        case 'afaName': {
            if (choice === '0') return home(msisdn, services, labels, state.shop)
            const name = parseName(choice)
            if (!name.ok) return ask(TEXT.badName, state)
            return ask(TEXT.afaId, { ...state, step: 'afaId', afa: { ...state.afa, fullName: name.value } })
        }

        case 'afaId': {
            if (choice === '0') return ask(TEXT.afaName, { ...state, step: 'afaName' })
            const id = parseGhanaCard(choice)
            if (!id.ok) return ask(TEXT.badId, state)
            return ask(TEXT.afaDob, { ...state, step: 'afaDob', afa: { ...state.afa, idNumber: id.value } })
        }

        case 'afaDob': {
            if (choice === '0') return ask(TEXT.afaId, { ...state, step: 'afaId' })
            const dob = parseDob(choice)
            if (!dob.ok) return ask(dob.reason === 'age' ? TEXT.under18 : TEXT.badDob, state)
            return regionScreen({ ...state, afa: { ...state.afa, dob: dob.value }, page: 0 })
        }

        case 'afaRegion': {
            if (choice === '0') {
                return (state.page ?? 0) > 0 ? regionScreen({ ...state, page: state.page! - 1 }) : ask(TEXT.afaDob, { ...state, step: 'afaDob', options: undefined })
            }
            // Resolve against the list the caller saw.
            const picked = state.options?.[choice]
            if (!picked) return regionScreen(state, TEXT.invalid)
            if (picked === 'more') return regionScreen({ ...state, page: (state.page ?? 0) + 1 })
            return ask(TEXT.afaLocation, { ...state, step: 'afaLoc', afa: { ...state.afa, region: picked }, options: undefined, page: undefined })
        }

        case 'afaLoc': {
            if (choice === '0') return regionScreen({ ...state, page: 0 })
            const place = parseLocation(choice)
            if (!place.ok) return ask(TEXT.badLocation, state)
            return whoScreen(msisdn, { ...state, step: 'who', afa: { ...state.afa, location: place.value } })
        }

        case 'type': {
            if (choice === '0') return home(msisdn, services, labels, state.shop)
            // Resolve against the list the caller saw, never by position in a fresh query.
            const typeId = state.options?.[choice]
            if (!typeId) return typeScreen(msisdn, state, services, labels, TEXT.invalid)
            return qtyScreen(msisdn, { step: 'qty', shop: state.shop, product: 'results', typeId }, services, labels)
        }

        case 'qty': {
            if (choice === '0') return typeScreen(msisdn, { step: 'type', shop: state.shop, product: 'results' }, services, labels)
            const max = await services.voucherMax(state.shop)
            if (!max) return home(msisdn, services, labels, state.shop, TEXT.nothingHere)
            // A whole number only: what is typed is what is priced.
            if (!/^\d{1,3}$/.test(choice) || Number(choice) < 1 || Number(choice) > max) return ask(TEXT.badQuantity(max), state)
            return whoScreen(msisdn, { ...state, step: 'who', quantity: Number(choice) })
        }

        case 'otp': {
            if (choice === '0') {
                // Back must not open the menu to a non-member who got here from the shop-code screen.
                if (!state.shop && shopCodeRequired && !(await services.isMember(msisdn))) return codeScreen(msisdn, services)
                return home(msisdn, services, labels, state.shop)
            }
            // Digits only, so nothing else is ever sent to Paystack.
            if (!/^\d{4,8}$/.test(choice)) return ask(TEXT.wrongOtp, state)
            const result = await services.submitOtp(msisdn, choice)
            if (result === 'ok') return done(TEXT.momoSent)
            if (result === 'wrong') return ask(TEXT.wrongOtp, state)
            return done(result === 'locked' ? TEXT.otpLocked : TEXT.otpExpired)
        }

        case 'network': {
            if (choice === '0') return home(msisdn, services, labels, state.shop)
            const product = state.product ?? 'data'
            const network = /^[1-9]$/.test(choice) ? PRODUCT_NETWORKS[product][Number(choice) - 1] : undefined
            if (!network) return networkScreen(labels, product, state.shop, TEXT.invalid)
            // A direct airtime sale is paid from a wallet, so tell a caller with no account now, not after a priced screen.
            if (product === 'airtime' && !state.shop && !(await services.isMember(msisdn))) return done(TEXT.needsWallet)
            if (product === 'airtime') return amountScreen(msisdn, { step: 'amount', shop: state.shop, product, network }, services, labels)
            return bundleScreen(msisdn, { step: 'bundles', shop: state.shop, product, network, page: 0 }, services, labels)
        }

        case 'amount': {
            if (choice === '0') return networkScreen(labels, 'airtime', state.shop)
            // Whole cedis or pesewas, never more than two decimals: what is typed is what is charged.
            if (!/^\d{1,4}(\.\d{1,2})?$/.test(choice)) return ask(TEXT.badAmount, state)
            const amount = Number(choice)
            const limits = await services.airtimeLimits(msisdn, state.network!, state.shop)
            if (!limits) return networkScreen(labels, 'airtime', state.shop, TEXT.nothingHere)
            if (amount < limits.min || amount > limits.max) return ask(TEXT.amountRange(limits.min, limits.max), state)
            return whoScreen(msisdn, { ...state, step: 'who', amount })
        }

        case 'bundles': {
            if (choice === '0') {
                return (state.page ?? 0) > 0
                    ? bundleScreen(msisdn, { ...state, page: state.page! - 1 }, services, labels)
                    : networkScreen(labels, state.product ?? 'data', state.shop)
            }
            // Resolve against the list the caller actually saw, never by position in a fresh query.
            const picked = state.options?.[choice]
            if (!picked) return bundleScreen(msisdn, state, services, labels, TEXT.invalid)
            if (picked === 'more') return bundleScreen(msisdn, { ...state, page: (state.page ?? 0) + 1 }, services, labels)
            return whoScreen(msisdn, { step: 'who', shop: state.shop, product: 'data', network: state.network, page: state.page, packageId: picked })
        }

        case 'who':
            if (choice === '0') {
                if (state.product === 'airtime') return amountScreen(msisdn, state, services, labels)
                if (state.product === 'results') return qtyScreen(msisdn, state, services, labels)
                if (state.product === 'afa') return ask(TEXT.afaLocation, { ...state, step: 'afaLoc' })
                return bundleScreen(msisdn, state, services, labels)
            }
            // "Me" always comes from the gateway's number for this request, never from saved state.
            if (choice === '1') return acceptRecipient(msisdn, state, msisdn, services, labels)
            if (choice === '2') return ask(TEXT.enterPhone, { ...state, step: 'phone' })
            return whoScreen(msisdn, state, TEXT.invalid)

        case 'phone': {
            if (choice === '0') return whoScreen(msisdn, state)
            const phone = validateGhanaianPhone(choice)
            if (!phone.isValid) return ask(TEXT.badPhone, state)
            return acceptRecipient(msisdn, state, phone.normalizedNumber, services, labels)
        }

        case 'confirm': {
            if (choice === '0') return done(TEXT.cancelled)
            if (choice !== '1') return confirmScreen(labels, state, TEXT.invalid)
            // The price or stock may have changed since the screen was drawn (or saved).
            const quote = await quoteFor(msisdn, state, state.recipient!, services)
            if (!quote) return done(TEXT.unavailable)
            if (Math.abs(quote.total - state.total!) >= 0.005) return confirmScreen(labels, { ...state, total: quote.total })
            if (state.product === 'airtime' || state.product === 'results' || state.product === 'afa') {
                // A shop sells these for Mobile Money. A direct sale is paid from the member's wallet.
                if (state.shop) return submit(msisdn, state, services, 'momo')
                const wallet = await walletFor(msisdn, state, services)
                if (!wallet) return done(TEXT.needsWallet)
                if (wallet.balance < wallet.total || Math.abs(wallet.total - state.total!) >= 0.005) return done(TEXT.lowBalance)
                return submit(msisdn, { ...state, walletTotal: wallet.total }, services, 'wallet')
            }
            // Wallet payment is for direct sales: a shop sale is settled by the storefront processor.
            // A wallet that cannot cover the price is not offered at all.
            const wallet = state.shop ? null : usableWallet(await services.wallet(msisdn, state.packageId!))
            return wallet ? payScreen(state, wallet) : submit(msisdn, state, services, 'momo')
        }

        case 'pay': {
            if (choice === '0') return done(TEXT.cancelled)
            if (choice === '1') return submit(msisdn, state, services, 'momo')
            const wallet = state.shop ? null : usableWallet(await services.wallet(msisdn, state.packageId!))
            // The balance may have dropped since the screen was drawn: show Mobile Money only.
            if (choice !== '2' || !wallet) return payScreen(state, wallet, TEXT.invalid)
            // The server re-prices and re-checks the balance when it takes the money.
            return submit(msisdn, { ...state, walletTotal: wallet.total }, services, 'wallet')
        }

        default:
            return start(msisdn, services)
    }
}

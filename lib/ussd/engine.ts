/**
 * The USSD menus. Knows nothing about the gateway or the database: both are passed in, so the
 * whole flow can be run in a test (scripts/test-ussd-flow.ts).
 *
 * Steps: [resume] -> [code] -> home -> network -> bundles -> who -> [phone] -> confirm
 *        -> [pay -> pin]
 */
import { DATA_NETWORKS } from '@/lib/network-stock'
import { checkRecipientNetwork, validateGhanaianPhone } from '@/lib/phone-validation'
import { TEXT, amountLabel, networkLabel, shopLabel, sizeLabel } from './labels'

export const PAGE_SIZE = 5

export type Step = 'resume' | 'code' | 'home' | 'network' | 'bundles' | 'who' | 'phone' | 'confirm' | 'pay' | 'pin'

export interface ShopRef { id: string; slug: string; name: string }
export interface Bundle { id: string; size: string; price: number }

export interface UssdState {
    step: Step
    shop?: ShopRef
    network?: string
    page?: number
    /** Option number -> package id, saved when the page was rendered. */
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
/** `total` is the member's own price, which only wallet payment gets. */
export interface Wallet { balance: number; hasPin: boolean; total: number }
export type Purchase = { packageId: string; network: string; recipient: string; total: number; shop?: ShopRef }

export interface UssdServices {
    /** The master switch and the guest storefront switch. */
    settings(): Promise<{ enabled: boolean; shopCodeRequired: boolean }>
    isMember(msisdn: string): Promise<boolean>
    findShop(code: string): Promise<ShopRef | null>
    listBundles(msisdn: string, network: string, shop?: ShopRef): Promise<Bundle[]>
    /** The server's price for exactly this purchase, or null when it cannot be sold. */
    quote(msisdn: string, packageId: string, recipient: string, shop?: ShopRef): Promise<Quote | null>
    isBlacklisted(phone: string): Promise<boolean>
    /** The dialler's wallet for this package, or null when no account of theirs can pay here. */
    wallet(msisdn: string, packageId: string): Promise<Wallet | null>
    checkPin(msisdn: string, pin: string): Promise<'ok' | 'wrong' | 'locked'>
    payMomo(msisdn: string, purchase: Purchase): Promise<{ ok: boolean; message?: string }>
    payWallet(msisdn: string, purchase: Purchase): Promise<{ ok: boolean; message?: string }>
    /** True for the first caller only: one session can submit one payment. */
    claimSubmit(): Promise<boolean>
}

export type Reply = { message: string; end: boolean; state?: UssdState }

const ask = (message: string, state: UssdState): Reply => ({ message, end: false, state })
const done = (message: string): Reply => ({ message, end: true })

const lines = (...parts: Array<string | false | undefined>) => parts.filter(Boolean).join('\n')

// ── Screens ──────────────────────────────────────────────────────────────────

function homeScreen(shop?: ShopRef, notice?: string): Reply {
    return ask(lines(notice, shop ? shopLabel(shop.name) : TEXT.welcome,`1. ${TEXT.serviceData}`, TEXT.exit), { step: 'home', shop })
}

function networkScreen(shop?: ShopRef, notice?: string): Reply {
    return ask(
        lines(notice, TEXT.chooseNetwork, ...DATA_NETWORKS.map((n, i) => `${i + 1}. ${networkLabel(n)}`), TEXT.back),
        { step: 'network', shop },
    )
}

async function bundleScreen(msisdn: string, state: UssdState, services: UssdServices, notice?: string): Promise<Reply> {
    const bundles = await services.listBundles(msisdn, state.network!, state.shop)
    if (bundles.length === 0) return networkScreen(state.shop, TEXT.nothingHere)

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

function confirmScreen(state: UssdState, notice?: string): Reply {
    return ask(
        lines(notice, TEXT.confirm(state.network!, state.size!, state.recipient!, state.total!), TEXT.confirmOptions),
        { ...state, step: 'confirm' },
    )
}

function payScreen(state: UssdState, wallet: Wallet, notice?: string): Reply {
    return ask(
        lines(notice, TEXT.howToPay(state.total!), TEXT.walletOption(wallet.total, wallet.balance), TEXT.payCancel),
        { ...state, step: 'pay', walletTotal: undefined },
    )
}

/** Re-draw the screen a saved state was on, without treating anything as input. */
async function redraw(msisdn: string, state: UssdState, services: UssdServices): Promise<Reply> {
    switch (state.step) {
        case 'bundles': return bundleScreen(msisdn, state, services)
        case 'who': return whoScreen(msisdn, state)
        case 'phone': return ask(TEXT.enterPhone, state)
        // A resumed payment goes back to confirm with a fresh price, never straight to payment.
        case 'confirm':
        case 'pay':
        case 'pin':
            return quoteAndConfirm(msisdn, state, state.recipient!, services)
        default: return homeScreen(state.shop)
    }
}

async function quoteAndConfirm(msisdn: string, state: UssdState, recipient: string, services: UssdServices): Promise<Reply> {
    const quote = await services.quote(msisdn, state.packageId!, recipient, state.shop)
    if (!quote) return networkScreen(state.shop, TEXT.nothingHere)
    return confirmScreen({ ...state, recipient, size: quote.size, total: quote.total })
}

async function acceptRecipient(msisdn: string, state: UssdState, recipient: string, services: UssdServices): Promise<Reply> {
    const retry = (message: string) => ask(message, { ...state, step: 'phone' as const })
    if (!checkRecipientNetwork(recipient, state.network!).ok) return retry(TEXT.wrongNetwork)
    if (await services.isBlacklisted(recipient)) return retry(TEXT.blockedPhone)
    return quoteAndConfirm(msisdn, state, recipient, services)
}

async function submit(msisdn: string, state: UssdState, services: UssdServices, method: 'momo' | 'wallet'): Promise<Reply> {
    // Checked at the moment of payment: the list may have changed since the number was entered.
    if (await services.isBlacklisted(state.recipient!)) return done(TEXT.unavailable)
    if (!(await services.claimSubmit())) return done(TEXT.alreadyDone)
    const purchase: Purchase = {
        packageId: state.packageId!,
        network: state.network!,
        recipient: state.recipient!,
        total: method === 'wallet' ? state.walletTotal! : state.total!,
        shop: state.shop,
    }
    if (method === 'momo') {
        const result = await services.payMomo(msisdn, purchase)
        return done(result.ok ? TEXT.momoSent : result.message ?? TEXT.error)
    }
    const result = await services.payWallet(msisdn, purchase)
    return done(result.ok ? TEXT.walletPaid : result.message ?? TEXT.error)
}

// ── Entry points ─────────────────────────────────────────────────────────────

/** A new dial. `shopCode` is anything dialled after the base code (*426*153*CODE#). */
export async function start(
    msisdn: string,
    services: UssdServices,
    opts: { shopCode?: string; saved?: UssdState | null } = {},
): Promise<Reply> {
    const { enabled, shopCodeRequired } = await services.settings()
    if (!enabled) return done(TEXT.unavailable)

    if (opts.shopCode) {
        const shop = await services.findShop(opts.shopCode)
        return shop ? homeScreen(shop) : ask(TEXT.badShopCode, { step: 'code' })
    }
    if (opts.saved) return ask(TEXT.resume, { step: 'resume', saved: opts.saved })
    if (shopCodeRequired && !(await services.isMember(msisdn))) return ask(TEXT.enterShopCode, { step: 'code' })
    return homeScreen()
}

/** One key press in an open session. */
export async function advance(msisdn: string, state: UssdState, input: string, services: UssdServices): Promise<Reply> {
    const { enabled, shopCodeRequired } = await services.settings()
    if (!enabled) return done(TEXT.unavailable)

    const choice = input.trim()

    // The storefront gate: with it on, a non-member only ever sees a shop's menu.
    if (!state.shop && !['code', 'resume'].includes(state.step) && shopCodeRequired && !(await services.isMember(msisdn))) {
        return ask(TEXT.enterShopCode, { step: 'code' })
    }

    switch (state.step) {
        case 'resume': {
            if (choice === '2') return start(msisdn, services)
            if (choice !== '1' || !state.saved) return ask(lines(TEXT.invalid, TEXT.resume), state)
            const saved = state.saved
            if (!saved.shop && shopCodeRequired && !(await services.isMember(msisdn))) return start(msisdn, services)
            return redraw(msisdn, saved, services)
        }

        case 'code': {
            if (choice === '0') return done(TEXT.goodbye)
            const shop = await services.findShop(choice)
            return shop ? homeScreen(shop) : ask(TEXT.badShopCode, state)
        }

        case 'home':
            if (choice === '0') return done(TEXT.goodbye)
            return choice === '1' ? networkScreen(state.shop) : homeScreen(state.shop, TEXT.invalid)

        case 'network': {
            if (choice === '0') return homeScreen(state.shop)
            const network = /^[1-9]$/.test(choice) ? DATA_NETWORKS[Number(choice) - 1] : undefined
            if (!network) return networkScreen(state.shop, TEXT.invalid)
            return bundleScreen(msisdn, { step: 'bundles', shop: state.shop, network, page: 0 }, services)
        }

        case 'bundles': {
            if (choice === '0') {
                return (state.page ?? 0) > 0
                    ? bundleScreen(msisdn, { ...state, page: state.page! - 1 }, services)
                    : networkScreen(state.shop)
            }
            // Resolve against the list the caller actually saw, never by position in a fresh query.
            const picked = state.options?.[choice]
            if (!picked) return bundleScreen(msisdn, state, services, TEXT.invalid)
            if (picked === 'more') return bundleScreen(msisdn, { ...state, page: (state.page ?? 0) + 1 }, services)
            return whoScreen(msisdn, { step: 'who', shop: state.shop, network: state.network, page: state.page, packageId: picked })
        }

        case 'who':
            if (choice === '0') return bundleScreen(msisdn, state, services)
            // "Me" always comes from the gateway's number for this request, never from saved state.
            if (choice === '1') return acceptRecipient(msisdn, state, msisdn, services)
            if (choice === '2') return ask(TEXT.enterPhone, { ...state, step: 'phone' })
            return whoScreen(msisdn, state, TEXT.invalid)

        case 'phone': {
            if (choice === '0') return whoScreen(msisdn, state)
            const phone = validateGhanaianPhone(choice)
            if (!phone.isValid) return ask(TEXT.badPhone, state)
            return acceptRecipient(msisdn, state, phone.normalizedNumber, services)
        }

        case 'confirm': {
            if (choice === '0') return done(TEXT.cancelled)
            if (choice !== '1') return confirmScreen(state, TEXT.invalid)
            // The price or stock may have changed since the screen was drawn (or saved).
            const quote = await services.quote(msisdn, state.packageId!, state.recipient!, state.shop)
            if (!quote) return done(TEXT.unavailable)
            if (Math.abs(quote.total - state.total!) >= 0.005) return confirmScreen({ ...state, total: quote.total })
            // Wallet payment is for direct sales: a shop sale is settled by the storefront processor.
            const wallet = state.shop ? null : await services.wallet(msisdn, state.packageId!)
            return wallet ? payScreen(state, wallet) : submit(msisdn, state, services, 'momo')
        }

        case 'pay': {
            if (choice === '0') return done(TEXT.cancelled)
            if (choice === '1') return submit(msisdn, state, services, 'momo')
            const wallet = state.shop ? null : await services.wallet(msisdn, state.packageId!)
            if (!wallet) return done(TEXT.error)
            if (choice !== '2') return payScreen(state, wallet, TEXT.invalid)
            if (!wallet.hasPin) return payScreen(state, wallet, TEXT.noPin)
            if (wallet.balance < wallet.total) return payScreen(state, wallet, TEXT.lowBalance)
            return ask(TEXT.enterPin(wallet.total), { ...state, step: 'pin', walletTotal: wallet.total })
        }

        case 'pin': {
            if (choice === '0') return done(TEXT.cancelled)
            if (state.shop || !state.walletTotal) return done(TEXT.error)
            if (!/^\d{4}$/.test(choice)) return ask(TEXT.wrongPin, state)
            const result = await services.checkPin(msisdn, choice)
            if (result === 'locked') return done(TEXT.pinLocked)
            if (result === 'wrong') return ask(TEXT.wrongPin, state)
            return submit(msisdn, state, services, 'wallet')
        }

        default:
            return start(msisdn, services)
    }
}

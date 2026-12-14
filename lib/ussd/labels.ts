/**
 * EVERY word a caller can see on the USSD screen lives in this file.
 *
 * The gateway (Uzo) does not permit real network names, the words "data" or "bundle", or
 * "GB", so no other file may put text on screen. Change wording here and nowhere else.
 * Internal names (database, website, suppliers) are untouched.
 */
import { BRAND } from '@/lib/brand'
import { PRODUCTS, PRODUCT_NETWORKS, NETWORK_MAX, PRODUCT_MAX, SCREEN_BUDGET, SHOP_NAME_MAX, DEFAULT_MENU_LABELS, networkName, productName, type MenuLabels } from './menu-labels'

/** A package size: "5GB" -> "5Gg", "86mb+83.24 minutes" -> "86Mg+83.24 mins". */
export const sizeLabel = (size: string) =>
    size.trim().replace(/\s*GB/gi, 'Gg').replace(/\s*MB/gi, 'Mg').replace(/minutes?/gi, 'mins')

/** Shop names are typed by their owners, so they are cleaned before they reach the screen. */
const nameRewrites = (labels: MenuLabels): Array<[RegExp, string]> => {
    const net = (n: string) => networkName(labels, 'data', n)
    return [
        // Admin names cannot contain "$" (see nameProblem), so they are safe as replacement text.
        [/mtn/gi, net('MTN')],
        [/vodafone|telecel|voda/gi, net('Telecel')],
        [/airtel[\s-]*tigo|airtel|tigo/gi, 'AT'],
        [/(?:\bAT[\s-]*)?big[\s-]*time/gi, net('AT-BigTime')],
        [/(?:\bAT[\s-]*)?\bi[\s-]*share/gi, net('AT-iShare')],
        [/bundles?|data/gi, ''],
        [/(\d)\s*GB/gi, '$1Gg'],
        [/\bGB\b/gi, ''],
    ]
}

export const shopLabel = (name: string, labels: MenuLabels = DEFAULT_MENU_LABELS) => {
    const clean = nameRewrites(labels).reduce((text, [find, put]) => text.replace(find, put), name)
    return clean.replace(/\s{2,}/g, ' ').trim().slice(0, SHOP_NAME_MAX) || TEXT.welcome
}

/**
 * Why a set of menu names would overflow or confuse a screen, or null when it fits. Builds the
 * longest home screen and every network screen, so a save that passes cannot hide an option.
 */
export function menuLabelsProblem(labels: MenuLabels, budget: number = SCREEN_BUDGET): string | null {
    const dup = (names: string[]) => new Set(names.map(n => n.toLowerCase())).size !== names.length
    // Products with no caller name are not on the menu, so they take no room.
    const products = PRODUCTS.map(p => productName(labels, p)).filter(Boolean)
    if (dup(products)) return 'Two products have the same name.'
    const home = [ 'x'.repeat(SHOP_NAME_MAX), ...products.map((n, i) => `${i + 1}. ${n}`), `${products.length + 1}. ${TEXT.enterCodeOption}`, TEXT.exit ].join('\n')
    if (home.length > budget) return `The first screen would be ${home.length - budget} characters too long. Shorten the product names.`
    for (const product of PRODUCTS) {
        // Products without a network screen (results, registration), or not named yet, have nothing to check.
        if (PRODUCT_NETWORKS[product].length === 0 || !productName(labels, product)) continue
        const names = PRODUCT_NETWORKS[product].map(n => networkName(labels, product, n))
        if (dup(names)) return `Two networks under ${productName(labels, product)} have the same name.`
        const screen = [TEXT.chooseNetwork, ...names.map((n, i) => `${i + 1}. ${n}`), TEXT.back].join('\n')
        if (screen.length > budget) return `The network screen under ${productName(labels, product)} would be ${screen.length - budget} characters too long. Shorten the network names.`
    }
    return null
}

export { PRODUCT_MAX, NETWORK_MAX }

/** An amount of money. "GHS" rather than the cedi sign, which many handsets cannot draw. */
export const amountLabel = (amount: number) => `GHS ${amount.toFixed(2)}`

export const TEXT = {
    welcome: `Welcome to ${BRAND.name}`,
    exit: '0. Exit',
    back: '0. Back',
    more: 'More',
    goodbye: 'Goodbye.',
    unavailable: 'This service is not available right now.',
    error: 'Something went wrong. Please dial again.',
    invalid: 'Invalid choice.',
    resume: 'You have an unfinished request.\n1. Continue\n2. Start again',
    enterShopCode: 'Enter shop code:\n0. Exit',
    badShopCode: 'Code not found. Try again:\n0. Exit',
    chooseNetwork: 'Choose network:',
    nothingHere: 'Nothing available here.',
    chooseBundle: 'Choose:',
    who: 'Who is it for?',
    self: 'Me',
    other: 'Another number',
    enterPhone: 'Enter the number:\n0. Back',
    badPhone: 'That number is not valid. Enter it again:\n0. Back',
    wrongNetwork: 'That number does not match the network chosen. Enter another:\n0. Back',
    blockedPhone: 'That number cannot be used. Enter another:\n0. Back',
    /** `network` is the name already chosen by the admin (see networkName). */
    confirm: (network: string, size: string, phone: string, total: number) =>
        `${network} ${sizeLabel(size)}\nTo: ${phone}\nTotal: ${amountLabel(total)}`,
    confirmOptions: '1. Confirm\n0. Cancel',
    enterAmount: (min: number, max: number) => `Enter the amount in GHS (${min} to ${max}):\n0. Back`,
    badAmount: 'That amount is not valid. Enter it again:\n0. Back',
    amountRange: (min: number, max: number) => `The amount must be from ${min} to ${max}. Enter it again:\n0. Back`,
    fromWallet: `Paid from your ${BRAND.walletName}`,
    /** Airtime, results checker and registration with no shop are paid from a wallet only. */
    needsWallet: `This is paid from a ${BRAND.walletName}. Dial again with a shop code to pay with Mobile Money.`,
    enterQuantity: (max: number) => `How many? (1 to ${max}):\n0. Back`,
    badQuantity: (max: number) => `Enter a whole number from 1 to ${max}:\n0. Back`,
    soldOut: 'Sold out. Please try again later.',
    // AFA registration. Nothing the caller types here is ever shown back.
    afaName: 'Enter your full name (first and last):\n0. Back',
    badName: 'Use letters only, first and last name. Enter it again:\n0. Back',
    afaId: 'Enter your Ghana Card number (GHA-XXXXXXXXX-X):\n0. Back',
    badId: 'That card number is not valid. Enter it again (GHA-XXXXXXXXX-X):\n0. Back',
    afaDob: 'Enter your date of birth as DDMMYYYY:\n0. Back',
    badDob: 'That date is not valid. Enter it as DDMMYYYY:\n0. Back',
    under18: 'You must be 18 or older to register. Enter another date:\n0. Back',
    chooseRegion: 'Choose your region:',
    afaLocation: 'Enter your town or area:\n0. Back',
    badLocation: 'Use letters and numbers only. Enter it again:\n0. Back',
    confirmAfa: (phone: string, total: number) =>
        `AFA registration\nNumber: ${phone}\nTotal: ${amountLabel(total)}`,
    afaPaid: `Paid from your ${BRAND.walletName}. Your registration has been submitted.`,
    /** `what` is "2 x WAEC": the admin's own voucher name. The voucher is sent by SMS, never shown on screen. */
    confirmVoucher: (what: string, phone: string, total: number) =>
        `${what}\nSent by SMS to: ${phone}\nTotal: ${amountLabel(total)}`,
    howToPay: (total: number) => `Pay with:\n1. Mobile Money ${amountLabel(total)}`,
    walletOption: (total: number, balance: number) => `2. ${BRAND.walletName} ${amountLabel(total)} (has ${amountLabel(balance)})`,
    payCancel: '0. Cancel',
    lowBalance: `Your ${BRAND.walletName} balance is too low.`,
    cancelled: 'Request cancelled.',
    momoSent: 'Approve the payment prompt that appears on your phone shortly. If you get a code instead, dial again and choose Enter code.',
    /** Shown on the home screen while the number has a payment waiting for its code. */
    enterCodeOption: 'Enter code',
    enterShopCodeOrCode: 'Enter shop code, or 1 to enter a code you were sent:\n0. Exit',
    enterOtp: 'Enter the code sent to you:\n0. Back',
    wrongOtp: 'Wrong code. Enter it again:\n0. Back',
    otpLocked: 'Too many wrong codes. Please buy again.',
    otpExpired: 'This code has expired. Please buy again.',
    walletPaid: `Paid from your ${BRAND.walletName}. Your request is being processed.`,
    voucherPaid: `Paid from your ${BRAND.walletName}. Your voucher will be sent to you.`,
    alreadyDone: 'This request was already submitted.',
} as const

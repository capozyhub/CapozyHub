/**
 * EVERY word a caller can see on the USSD screen lives in this file.
 *
 * The gateway (Uzo) does not permit real network names or a plain price list, so no other
 * file may put text on screen. The values below are neutral placeholders until the owner's
 * wording arrives: change them here and nowhere else.
 */
import { BRAND } from '@/lib/brand'

/** Internal network name (data_packages.network) -> what the screen shows. */
const NETWORK_LABELS: Record<string, string> = {
    'MTN': 'Type A',
    'Telecel': 'Type B',
    'AT-iShare': 'Type C',
    'AT-BigTime': 'Type D',
}

export const networkLabel = (network: string) => NETWORK_LABELS[network] ?? 'Other'

/** A bundle size such as "5GB". */
export const sizeLabel = (size: string) => size.replace(/\s*GB/i, ' units')

/** An amount of money. */
export const amountLabel = (amount: number) => amount.toFixed(2)

export const TEXT = {
    welcome: `Welcome to ${BRAND.name}`,
    serviceData: 'Buy a package',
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
    chooseNetwork: 'Choose a type:',
    nothingHere: 'Nothing available here.',
    chooseBundle: 'Choose:',
    who: 'Who is it for?',
    self: 'Me',
    other: 'Another number',
    enterPhone: 'Enter the number:\n0. Back',
    badPhone: 'That number is not valid. Enter it again:\n0. Back',
    wrongNetwork: 'That number does not match the type chosen. Enter another:\n0. Back',
    blockedPhone: 'That number cannot be used. Enter another:\n0. Back',
    confirm: (network: string, size: string, phone: string, total: number) =>
        `${networkLabel(network)} ${sizeLabel(size)}\nTo: ${phone}\nTotal: ${amountLabel(total)}`,
    confirmOptions: '1. Confirm\n0. Cancel',
    howToPay: (total: number) => `Pay with:\n1. Mobile Money ${amountLabel(total)}`,
    walletOption: (total: number, balance: number) => `2. Wallet ${amountLabel(total)} (has ${amountLabel(balance)})`,
    payCancel: '0. Cancel',
    enterPin: (total: number) => `Wallet PIN to pay ${amountLabel(total)}:\n0. Cancel`,
    wrongPin: 'Wrong PIN. Enter it again:\n0. Cancel',
    pinLocked: 'Wallet PIN locked. Set a new one on your dashboard.',
    noPin: 'Set a wallet PIN on your dashboard first.',
    lowBalance: 'Your wallet balance is too low.',
    cancelled: 'Request cancelled.',
    momoSent: 'Approve the payment prompt that appears on your phone shortly.',
    walletPaid: 'Paid from your wallet. Your request is being processed.',
    alreadyDone: 'This request was already submitted.',
} as const

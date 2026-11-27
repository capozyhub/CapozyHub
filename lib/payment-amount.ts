// lib/payment-amount.ts
//
// The amount Paystack reports for a successful charge, in the minor unit (pesewas).
// Callers used to pass `tx.amount || 0`, so a response with no amount reached a processor as 0
// and was recorded as an amount MISMATCH, as if the customer had underpaid, instead of as
// "could not be verified yet". Every order processor now refuses a missing or non-positive
// amount up front and leaves the order for the next webhook or reconciliation run, which is
// what the wallet and upgrade processors in lib/payments.ts already do.

export const AMOUNT_UNVERIFIED_ERROR = 'Payment amount could not be verified'

/** True only for a finite, positive number: a real charge always has one. */
export function hasProviderAmount(amount: unknown): amount is number {
    return typeof amount === 'number' && Number.isFinite(amount) && amount > 0
}

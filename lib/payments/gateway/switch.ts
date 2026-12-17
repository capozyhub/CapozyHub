import type { PaymentFlow } from './types'

/** The flows that have their own gateway switch, with the names admins see. Flows not listed still pay through Paystack. */
export const PAYMENT_FLOWS: ReadonlyArray<{ id: PaymentFlow; label: string }> = [
    { id: 'ussd', label: 'USSD' },
]

export type SwitchPlan = { ok: true } | { ok: false; status: number; error: string }

/** Pure checks for an admin switch request. Switching back to Paystack is always allowed. */
export function planGatewaySwitch(input: { flow: unknown; target: unknown; confirm: unknown; moolreConfigured: boolean }): SwitchPlan {
    if (!PAYMENT_FLOWS.some(f => f.id === input.flow)) {
        return { ok: false, status: 400, error: 'Choose a payment type to change.' }
    }
    if (input.target !== 'paystack' && input.target !== 'moolre') {
        return { ok: false, status: 400, error: 'Choose Paystack or Moolre.' }
    }
    if (input.confirm !== true) {
        return { ok: false, status: 400, error: 'Confirm the change to continue.' }
    }
    if (input.target === 'moolre' && !input.moolreConfigured) {
        return { ok: false, status: 409, error: 'Moolre is not set up yet. Add the Moolre keys in Vercel first.' }
    }
    return { ok: true }
}

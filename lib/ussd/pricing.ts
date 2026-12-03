/** Which price a USSD Mobile Money sale gets. Pure, so the guard test can pin it down. */
export interface RolePrice {
    /** Before the USSD fee. */
    base: number
    role: string
    /** A sub-agent sale: what the recruiter earns from it. */
    recruiter: { recruiterId: string; subUserId: string; amount: number } | null
}

/**
 * The dialling account's role price, but never more than the public price. A signup number is
 * unverified, so whoever put a stranger's number on a sub-account must not be able to raise
 * what that stranger pays, or earn from a sale priced above the public one.
 */
export function pickMomoPrice(publicPrice: number, own: RolePrice | null): RolePrice {
    return own && own.base <= publicPrice ? own : { base: publicPrice, role: 'customer', recruiter: null }
}

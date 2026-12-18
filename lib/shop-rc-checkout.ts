/**
 * What a shop's results-checker sale costs, and the open order a Mobile Money charge settles.
 *
 * The USSD menu uses this. It repeats the pricing in app/api/shop/results-checker/charge/route.ts
 * (the website's charge): if one changes, change the other, or the two surfaces will quote
 * different prices. Everything is read from the database: nothing the caller typed sets a price.
 *
 * Profit is NOT credited here. The shop owner is paid by processRCShopOrder after the payment
 * is confirmed (the Paystack webhook), from the order row this file creates.
 */
import { randomBytes } from 'crypto'
import {
    isStorefrontRCEnabled,
    getMaxQuantity,
    getTypeById,
    getAvailableCount,
    calculateRCPrice,
    getRCSettings,
    resolveShopRCMarkup,
    effectiveRoleFromExpiry,
    applySubAgentRcOverride,
    type RCType,
    type RCBreakdown,
} from '@/lib/results-checker-service'
import { resolveSubAgentContext } from '@/lib/sub-agent-account'
import { resolveSubAgentRcCost } from '@/lib/sub-agent-rc-pricing'
import { isValidResultsCheckerPhone, normalizeResultsCheckerPhone } from '@/lib/results-checker-utils'
import { validateGhanaianPhone } from '@/lib/phone-validation'
import { readUssdFeePercent, ussdFeeOf } from '@/lib/shop-checkout'

export type ShopRcCheckout =
    | { ok: false; reason: 'off' | 'shop' | 'type' | 'quantity' | 'stock' | 'phone' | 'price' }
    | {
        ok: true
        shopId: string
        shopName: string
        shopSlug: string
        type: RCType
        quantity: number
        cleanPhone: string
        breakdown: RCBreakdown
        /** Unit price including the shop's markup, as stored on the order. */
        unitPrice: number
        /** The admin's USSD fee in cedis, included in totalPesewas. */
        ussdFee: number
        totalPesewas: number
    }

/** Whether a shop's results-checker storefront sales are switched on, and the most one order may hold. */
export async function shopRcLimits(): Promise<{ maxQuantity: number } | null> {
    if (!(await isStorefrontRCEnabled())) return null
    return { maxQuantity: await getMaxQuantity() }
}

export async function computeShopRcCheckout(
    db: any,
    input: { shopId: string; typeId: string; quantity: number; recipient: string; noPaymentFees?: boolean },
): Promise<ShopRcCheckout> {
    const { shopId, typeId, quantity } = input
    if (!Number.isInteger(quantity) || quantity < 1) return { ok: false, reason: 'quantity' }

    // The voucher goes to this number by SMS, so it must be a real MTN/Telecel/AT one.
    const cleanPhone = normalizeResultsCheckerPhone(String(input.recipient))
    if (!isValidResultsCheckerPhone(cleanPhone) || !validateGhanaianPhone(cleanPhone).isValid) return { ok: false, reason: 'phone' }

    const { data: shop } = await db
        .from('shop_profiles')
        .select(`
            id, shop_name, shop_slug, owner_id, approval_status, is_active,
            results_checker_markup_customer, results_checker_markup_agent, results_checker_markup_dealer,
            owner:users!shop_profiles_owner_id_fkey(role, dealer_expires_at, agent_expires_at)
        `)
        .eq('id', shopId)
        .maybeSingle()
    if (!shop) return { ok: false, reason: 'shop' }

    const rawOwnerRole: string = shop.owner?.role || 'customer'
    if (shop.approval_status !== 'approved' || !shop.is_active || !['customer', 'agent', 'dealer', 'subagent', 'admin', 'sub-admin'].includes(rawOwnerRole)) {
        return { ok: false, reason: 'shop' }
    }
    if (!(await isStorefrontRCEnabled())) return { ok: false, reason: 'off' }
    if (quantity > (await getMaxQuantity())) return { ok: false, reason: 'quantity' }

    const type = await getTypeById(typeId)
    if (!type || !type.is_active) return { ok: false, reason: 'type' }

    // Stock is checked unless the admin lets paid orders wait for new vouchers.
    const rcSettings = await getRCSettings()
    if (rcSettings['results_checker_allow_backorders'] !== 'true' && (await getAvailableCount(typeId)) < quantity) {
        return { ok: false, reason: 'stock' }
    }

    // Expired agents and dealers are priced as customers, on every surface.
    const ownerRole = effectiveRoleFromExpiry(rawOwnerRole, shop.owner?.agent_expires_at, shop.owner?.dealer_expires_at)
    const pricingRole = ownerRole === 'dealer' ? 'dealer' : ownerRole === 'agent' ? 'agent' : 'customer'
    const flatMarkup = parseFloat(String(
        pricingRole === 'dealer' ? (shop.results_checker_markup_dealer ?? 0)
            : pricingRole === 'agent' ? (shop.results_checker_markup_agent ?? 0)
                : (shop.results_checker_markup_customer ?? 0),
    )) || 0
    const shopMarkup = await resolveShopRCMarkup(db, shop.id, typeId, flatMarkup)

    // A shop owned by a recruited sub-agent uses the sub-agent cost. Not configured: not for sale.
    let subAgentUnitPrice: number | null = null
    const subCtx = await resolveSubAgentContext(db, shop.owner_id)
    if (subCtx.isSub) {
        const sub = await resolveSubAgentRcCost(db, shop.owner_id, type, quantity)
        if (!sub.ok) return { ok: false, reason: 'price' }
        subAgentUnitPrice = sub.subCost
    }

    let breakdown: RCBreakdown
    try {
        breakdown = await calculateRCPrice({ type, quantity, userRole: pricingRole, shopMarkup, includePaystackFee: !input.noPaymentFees })
    } catch {
        return { ok: false, reason: 'price' }
    }
    if (subAgentUnitPrice !== null) breakdown = applySubAgentRcOverride(breakdown, subAgentUnitPrice, quantity)

    // The admin's USSD fee goes on top, as on a data sale. It is not part of the shop's markup.
    const ussdFee = input.noPaymentFees ? 0 : ussdFeeOf(breakdown.subtotal, await readUssdFeePercent(db))
    const totalPesewas = Math.round((breakdown.total + ussdFee) * 100)
    if (!Number.isFinite(totalPesewas) || totalPesewas <= 0) return { ok: false, reason: 'price' }

    return {
        ok: true,
        shopId: shop.id,
        shopName: String(shop.shop_name),
        shopSlug: String(shop.shop_slug),
        type,
        quantity,
        cleanPhone,
        breakdown,
        unitPrice: breakdown.unitPrice + breakdown.shopMarkup,
        ussdFee,
        totalPesewas,
    }
}

/**
 * Writes the open order BEFORE the charge, so the webhook can settle it. Returns the Paystack
 * reference, the order id and the metadata to send, or null when the order could not be saved.
 */
export async function createPendingShopRcOrder(
    db: any,
    checkout: Extract<ShopRcCheckout, { ok: true }>,
): Promise<{ reference: string; orderId: string; metadata: Record<string, unknown> } | null> {
    const reference = `RC-${checkout.shopId.slice(0, 8)}-${Date.now()}-${randomBytes(4).toString('hex')}`
    const { breakdown, type } = checkout
    const { data: order, error } = await db
        .from('results_checker_orders')
        .insert({
            shop_id: checkout.shopId, shop_name: checkout.shopName, shop_markup: breakdown.shopMarkup,
            customer_phone: checkout.cleanPhone, customer_email: null,
            type_id: type.id, type_name: type.name, quantity: checkout.quantity,
            unit_price: checkout.unitPrice, cost_price_at_time: type.cost_price,
            fee_amount: breakdown.paystackFee, total_paid: checkout.totalPesewas / 100,
            status: 'pending', payment_status: 'pending_payment', reference_code: reference,
            source: 'ussd_shop',
        })
        .select('id')
        .single()
    if (error || !order) {
        console.error('[USSD] could not save the voucher order:', error?.message)
        return null
    }
    return {
        reference,
        orderId: order.id,
        // The admin's cost price is not sent: it would show in the shop owner's Paystack dashboard.
        metadata: {
            rc_order_id: order.id, type_id: type.id, type_name: type.name, quantity: checkout.quantity,
            shop_id: checkout.shopId, shop_name: checkout.shopName, shop_slug: checkout.shopSlug,
            guest_phone: checkout.cleanPhone, guest_email: null,
            unit_price: checkout.unitPrice, shop_markup: breakdown.shopMarkup,
            subtotal: breakdown.subtotal, paystack_fee: breakdown.paystackFee, ussd_fee: checkout.ussdFee, total_charged: checkout.totalPesewas / 100,
            channel: 'ussd',
        },
    }
}

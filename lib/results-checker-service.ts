/**
 * Results Checker Service
 *
 * Core business logic for voucher purchasing, inventory management,
 * and shop order processing. Mirrors airtime/create wallet deduction pattern.
 */

import { createServerClient } from './supabase'
import { generateReferenceCode } from './utils'
import { AMOUNT_UNVERIFIED_ERROR, hasProviderAmount } from './payment-amount'
import { waitUntil } from '@vercel/functions'
import { resolveSubAgentRcCost } from '@/lib/sub-agent-rc-pricing'
import { hasSubAgentPricingConfigured } from '@/lib/sub-agent-pricing'
import { recordPendingSubAgentEarning } from '@/lib/sub-agent-earnings'
import { resolveSubAgentContext } from '@/lib/sub-agent-account'
import {
    getPriceForRole,
    resolveRcUnitPrice,
    applySubAgentRcOverride,
    type RCBreakdown,
    SUB_AGENT_PRICING_UNAVAILABLE_MESSAGE,
    SUB_AGENT_PRICING_UNAVAILABLE_STATUS,
} from '@/lib/results-checker-pricing'

// getPriceForRole/applySubAgentRcOverride/RCBreakdown/the SUB_AGENT_PRICING_UNAVAILABLE_*
// constants all moved to lib/results-checker-pricing.ts (a leaf module with no imports of its
// own) so lib/sub-agent-rc-pricing.ts can import getPriceForRole/resolveRcUnitPrice without
// pulling in this whole service — that was a real circular import (review finding I3) — and so
// applySubAgentRcOverride's own pure-arithmetic test doesn't need --env-file (review finding
// m3). Re-exported here so existing importers FROM this file keep working unchanged.
export { getPriceForRole, applySubAgentRcOverride, SUB_AGENT_PRICING_UNAVAILABLE_MESSAGE, SUB_AGENT_PRICING_UNAVAILABLE_STATUS }
export type { RCBreakdown }

// ─── Types ─────────────────────────────────────────────────────────────────

export interface RCType {
    id: string
    name: string
    customer_price: number
    agent_price: number
    dealer_price: number
    cost_price: number
    is_active: boolean
    display_order: number
    available_count?: number
    bulk_pricing?: Array<{ min_qty: number; max_qty: number; unit_price: number }>
}

export interface RCVoucher {
    id: string
    pin: string
    serial_number: string
}

export interface RCOrder {
    id: string
    reference_code: string
    type_name: string
    quantity: number
    unit_price: number
    total_paid: number
    status: string
    payment_status: string
    customer_phone: string | null
    customer_email: string | null
    inventory_ids: string[]
    delivered_via: string[]
    fulfilled_at: string | null
    created_at: string
}

export interface RCPriceBreakdown {
    unitPrice: number
    shopMarkup: number
    subtotal: number
    paystackFee: number
    total: number
}

// ─── Admin Settings Helpers ────────────────────────────────────────────────

export async function isRCEnabled(): Promise<boolean> {
    const supabase = createServerClient()
    const { data } = await (supabase.from('admin_settings') as any)
        .select('value')
        .eq('key', 'results_checker_enabled')
        .single()
    return data?.value === 'true'
}

export async function isStorefrontRCEnabled(): Promise<boolean> {
    const supabase = createServerClient()
    const { data } = await (supabase.from('admin_settings') as any)
        .select('value')
        .eq('key', 'results_checker_storefront_enabled')
        .single()
    return data?.value === 'true'
}

export async function getMaxQuantity(): Promise<number> {
    const supabase = createServerClient()
    const { data } = await (supabase.from('admin_settings') as any)
        .select('value')
        .eq('key', 'results_checker_max_quantity')
        .single()
    const parsed = data ? parseInt(data.value, 10) : NaN
    // A missing or malformed setting must never switch the cap off (NaN compares false with everything).
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 50
}

export async function getRCSettings(): Promise<Record<string, string>> {
    const supabase = createServerClient()
    const { data } = await (supabase.from('admin_settings') as any)
        .select('key, value')
        .in('key', [
            'results_checker_enabled',
            'results_checker_max_quantity',
            'results_checker_max_markup_customer',
            'results_checker_max_markup_agent',
            'results_checker_max_markup_dealer',
            'results_checker_reservation_timeout',
            'results_checker_paystack_fee_percent',
            // Backorder control: 'true' allows storefront purchases when stock = 0.
            // Defaults to 'false' (secure deny) if the key is absent.
            'results_checker_allow_backorders',
        ])
    const map: Record<string, string> = {}
    for (const row of (data || [])) map[row.key] = row.value
    return map
}

// ─── Type Queries ──────────────────────────────────────────────────────────

/**
 * Returns active types that have available inventory stock.
 */
export async function getAvailableTypes(): Promise<RCType[]> {
    const supabase = createServerClient()

    // SECURITY: cost_price is intentionally excluded here — it is the supplier margin
    // and must NEVER be returned to browser clients. It is only fetched by
    // getTypeById() for server-side pricing calculations (never exposed via API).
    const { data: types, error } = await (supabase
        .from('results_checker_types') as any)
        .select('id, name, customer_price, agent_price, dealer_price, is_active, display_order, bulk_pricing')
        .eq('is_active', true)
        .order('display_order', { ascending: true })

    if (error || !types) return []

    // Annotate with available count (parallel queries)
    const withCounts = await Promise.all(
        types.map(async (t: RCType) => {
            const count = await getAvailableCount(t.id)
            return { ...t, available_count: count }
        })
    )

    // Return all active types; out-of-stock ones are shown as disabled
    return withCounts
}

/**
 * Returns a single type by ID (including inactive).
 */
export async function getTypeById(typeId: string): Promise<RCType | null> {
    const supabase = createServerClient()
    const { data, error } = await (supabase
        .from('results_checker_types') as any)
        .select('*')
        .eq('id', typeId)
        .single()
    if (error || !data) return null
    return data as RCType
}

/**
 * Returns count of available (unreserved, unsold) inventory for a type.
 */
export async function getAvailableCount(typeId: string): Promise<number> {
    const supabase = createServerClient()
    const { count, error } = await (supabase
        .from('results_checker_inventory') as any)
        .select('id', { count: 'exact', head: true })
        .eq('type_id', typeId)
        .eq('status', 'available')
    if (error) return 0
    return count ?? 0
}

// ─── Pricing ───────────────────────────────────────────────────────────────

/**
 * Resolve a shop's RC markup for ONE exam type. The per-exam override in
 * `shop_rc_markups` (what the shop pricing UI actually writes) WINS; otherwise the
 * caller's flat role-based fallback (`results_checker_markup_{role}`) applies.
 *
 * SINGLE SOURCE OF TRUTH: the storefront (charge / initialize / breakdown) and the
 * USSD shop flow must BOTH call this. USSD previously read only the flat legacy field
 * and ignored `shop_rc_markups`, so shop RC USSD sales were mispriced and credited the
 * owner nothing. Centralising the per-exam lookup here prevents that drift recurring.
 */
export async function resolveShopRCMarkup(
    db: any,
    shopId: string,
    examTypeId: string,
    flatFallback: number,
): Promise<number> {
    const { data: exam } = await db
        .from('shop_rc_markups')
        .select('markup')
        .eq('shop_id', shopId)
        .eq('exam_type_id', examTypeId)
        .maybeSingle()
    if (exam && (exam as any).markup != null) {
        const m = parseFloat(String((exam as any).markup))
        if (Number.isFinite(m)) return m
    }
    return flatFallback
}

/**
 * Effective pricing role from the raw role + expiry timestamps. An EXPIRED dealer/agent
 * falls back to customer; a NULL expiry = lifetime/legacy, so honour the role column.
 * Single source of truth so a lapsed reseller is priced identically on every surface.
 *
 * MOVED to lib/effective-role.ts and re-exported here so existing importers keep working.
 * It had to leave this file so lib/api-auth.ts could use it for the developer API without pulling
 * in this whole service (import cycle). See that module for the boundary convention.
 */
export { effectiveRoleFromExpiry } from '@/lib/effective-role'

/**
 * Cap a shop's RC markup at the admin per-role maximum (results_checker_max_markup_{role};
 * 0 = uncapped). Shared by calculateRCPrice (storefront) and the USSD path so both CHARGE and
 * CREDIT the same capped markup — an uncapped USSD markup previously over-credited the owner
 * beyond the platform's dealer/agent ceiling.
 */
export function capRCMarkup(markup: number, userRole: string, settings: Record<string, string>): number {
    const suffix = userRole === 'dealer' ? 'dealer' : userRole === 'agent' ? 'agent' : 'customer'
    const maxMarkup = parseFloat(settings[`results_checker_max_markup_${suffix}`] || '0')
    return maxMarkup > 0 ? Math.min(markup, maxMarkup) : markup
}

/**
 * Calculates full price breakdown including shop markup + Paystack fee.
 * All arithmetic is server-side — never trust client prices.
 */
export async function calculateRCPrice(params: {
    type: RCType
    quantity: number
    userRole: string
    shopMarkup?: number
    includePaystackFee?: boolean
    settings?: Record<string, string>   // pass to avoid a per-call fetch (e.g. USSD per-quantity menu)
}): Promise<RCBreakdown> {
    const { type, quantity, userRole, shopMarkup = 0, includePaystackFee = false } = params
    const settings = params.settings ?? await getRCSettings()

    // Floor the role-based base at cost_price, and apply the bulk-pricing tier for this quantity
    // if configured and it qualifies — both via the single shared resolver (lib/results-checker-pricing.ts)
    // so calculateRCPrice and resolveSubAgentRcCost can never drift on what "the price" is for a
    // given (type, quantity, role) triple (review finding C1/I3).
    const { unitPrice: resolvedUnitPrice, matchedTier } = resolveRcUnitPrice(type, quantity, userRole)
    let unitPrice = resolvedUnitPrice

    // Safety: ensure unitPrice is never less than cost_price
    if (unitPrice < type.cost_price) {
        throw new Error('PRICING_ERROR_UNIT_BELOW_COST')
    }

    // Cap shop markup against the role-based maximum (0 = no cap). Shared with the USSD path.
    const appliedMarkup = capRCMarkup(shopMarkup, userRole, settings)

    const subtotal = parseFloat(((unitPrice + appliedMarkup) * quantity).toFixed(2))

    let paystackFee = 0
    if (includePaystackFee) {
        const feePercent = parseFloat(settings['results_checker_paystack_fee_percent'] || '1.95')
        paystackFee = parseFloat((subtotal * (feePercent / 100)).toFixed(2))
    }

    return {
        unitPrice,
        shopMarkup: appliedMarkup,
        subtotal,
        paystackFee,
        total: parseFloat((subtotal + paystackFee).toFixed(2)),
        appliedBulkTier: matchedTier || null,
    }
}

// ─── Wallet Purchase Flow ──────────────────────────────────────────────────

/**
 * The ONE place a voucher order is priced for a member: role price and bulk tier, then the
 * sub-agent override, which replaces the unit price entirely and fails closed when pricing is not
 * configured. The quote endpoint and the purchase both call this, so what the page shows and what
 * the wallet is charged cannot drift apart.
 * Throws SUB_AGENT_PRICING_UNAVAILABLE.
 */
export async function priceVoucherOrder(
    db: any,
    params: { userId: string; userRole: string; type: RCType; quantity: number; shopMarkup?: number },
): Promise<{ breakdown: RCBreakdown; recruiterMargin: { recruiterId: string; amount: number } | null; isSubAgent: boolean }> {
    const { userId, userRole, type, quantity, shopMarkup = 0 } = params
    let recruiterMargin: { recruiterId: string; amount: number } | null = null
    let subAgentUnitPrice: number | null = null

    // "No pricing configured" and "configured at zero markup" both resolve to a markup of 0 below,
    // so unconfigured sub-agents are blocked here explicitly (spec C4: unconfigured = unbuyable).
    const preCtx = await resolveSubAgentContext(db, userId)
    if (
        preCtx.isSub && preCtx.effectiveActive && preCtx.recruiterId
        && !(await hasSubAgentPricingConfigured(db, preCtx.recruiterId, userId, 'results_checker', type.id))
    ) {
        throw new Error('SUB_AGENT_PRICING_UNAVAILABLE')
    }

    const subCtx = await resolveSubAgentRcCost(db, userId, type, quantity)
    if (subCtx.isSub) {
        if (!subCtx.ok) throw new Error('SUB_AGENT_PRICING_UNAVAILABLE')
        subAgentUnitPrice = subCtx.subCost
        if (subCtx.recruiterEarns > 0 && subCtx.recruiterId) {
            recruiterMargin = { recruiterId: subCtx.recruiterId, amount: subCtx.recruiterEarns * quantity }
        }
    }

    // No Paystack fee for wallet purchases.
    const breakdown = await calculateRCPrice({ type, quantity, userRole, shopMarkup })
    if (subAgentUnitPrice !== null) {
        const overriddenSubtotal = parseFloat(((subAgentUnitPrice + breakdown.shopMarkup) * quantity).toFixed(2))
        breakdown.unitPrice = subAgentUnitPrice
        breakdown.subtotal = overriddenSubtotal
        breakdown.total = overriddenSubtotal + (breakdown.paystackFee ?? 0)
    }
    return { breakdown, recruiterMargin, isSubAgent: subCtx.isSub }
}
/**
 * Full wallet-based purchase flow.
 *   1. Price it server-side (role, bulk tier, sub-agent override); sub-agent pricing fails closed.
 *   2. place_results_checker_order does the rest in ONE database transaction: wallet debit, order,
 *      voucher assignment, recruiter earning, completion and ledger row.
 * Throws INSUFFICIENT_BALANCE, INSUFFICIENT_INVENTORY, RECENT_DUPLICATE, REFERENCE_IN_USE,
 * PRICE_CHANGED, SUB_AGENT_PRICING_UNAVAILABLE, VOUCHER_TYPE_NOT_FOUND, WALLET_NOT_FOUND or PAYMENT_FAILED.
 * `duplicate: true` means the same member already placed this reference; nothing was charged.
 */
export async function purchaseWithWallet(params: {
    userId: string
    userRole: string
    typeId: string
    quantity: number
    shopId?: string | null
    shopMarkup?: number
    customerPhone?: string | null
    customerEmail?: string | null
    customerName?: string | null
    // API threading (Task 6 / CONTROLLER RULING R2): the dashboard caller
    // (app/api/results-checker/purchase/route.ts) never passes any of these
    // three, so the defaults below MUST reproduce today's exact behaviour —
    // source falls back to the results_checker_orders column default
    // ('website', see supabase/migrations/20260606_add_source_to_orders.sql),
    // apiKeyId stays null, and referenceCode is generated internally exactly
    // as before.
    apiKeyId?: string | null
    source?: string
    referenceCode?: string
    /** Refuse the same type + quantity from the same member inside this many seconds (0 = off). */
    dedupeSeconds?: number
    /** The total the member confirmed on screen. A mismatch throws PRICE_CHANGED before any charge. */
    expectedTotal?: number
}): Promise<{ order: RCOrder; vouchers: RCVoucher[]; newBalance: number; duplicate: boolean }> {
    const {
        userId, userRole, typeId, quantity, shopId = null, shopMarkup = 0,
        customerPhone = null, customerEmail = null, customerName = null,
        apiKeyId = null, source = 'website', dedupeSeconds = 0,
    } = params
    const supabase = createServerClient()
    const db = supabase as any

    // Fetch type
    const type = await getTypeById(typeId)
    if (!type || !type.is_active) throw new Error('VOUCHER_TYPE_NOT_FOUND')

    // The exact price this member pays, sub-agent pricing included (fails closed before any money moves).
    const { breakdown, recruiterMargin } = await priceVoucherOrder(db, { userId, userRole, type, quantity, shopMarkup })

    // The member confirmed a total on screen; if prices moved since, stop and let them re-confirm.
    if (params.expectedTotal !== undefined && Math.abs(params.expectedTotal - breakdown.total) > 0.005) {
        throw new Error('PRICE_CHANGED')
    }
    // Caller's own reference (developer API, or the dashboard's per-attempt key) wins so the idempotency
    // lookup, the UNIQUE(reference_code) backstop and the echoed-back reference all line up.
    const referenceCode = params.referenceCode ?? `RC-${generateReferenceCode()}`

    // ── ONE transaction: debit + order + vouchers + recruiter earning + ledger ─────
    // place_results_checker_order either does all of it or none of it, so a failure here (no
    // stock, no balance, a reused reference) leaves the wallet exactly as it was: nothing to refund.
    const { data, error } = await db.rpc('place_results_checker_order', {
        p_user_id: userId,
        p_dedupe_seconds: dedupeSeconds,
        p_order: {
            reference_code:     referenceCode,
            user_role:          userRole,
            shop_id:            shopId,
            type_id:            typeId,
            type_name:          type.name,
            quantity,
            unit_price:         breakdown.unitPrice,
            shop_markup:        breakdown.shopMarkup,
            cost_price_at_time: type.cost_price,
            total_paid:         breakdown.total,
            source,
            api_key_id:         apiKeyId,
            // Persisted on the order so a later resend (button or retry cron) has someone to deliver to.
            customer_phone:     customerPhone,
            customer_email:     customerEmail,
            customer_name:      customerName,
            recruiter_id:       recruiterMargin?.recruiterId ?? null,
            recruiter_amount:   recruiterMargin?.amount ?? 0,
        },
    })

    if (error) {
        const text = `${error.message ?? ''} ${error.details ?? ''}`
        for (const code of ['INSUFFICIENT_BALANCE', 'INSUFFICIENT_INVENTORY', 'RECENT_DUPLICATE', 'WALLET_NOT_FOUND']) {
            if (text.includes(code)) throw new Error(code)
        }
        // reference_code is globally unique: this reference already belongs to someone else.
        if (error.code === '23505' || text.includes('duplicate key')) throw new Error('REFERENCE_IN_USE')
        console.error('[RC Service] place_results_checker_order failed:', error)
        throw new Error('PAYMENT_FAILED')
    }
    if (!data?.order?.id || !Array.isArray(data.vouchers)) {
        console.error('[RC Service] place_results_checker_order returned an unexpected shape:', data)
        throw new Error('PAYMENT_FAILED')
    }

    const order = data.order as RCOrder
    const vouchers = data.vouchers as RCVoucher[]

    if (data.duplicate) {
        // Same member, same reference: the order already exists. Nothing was charged this time.
        const { data: wallet } = await db.from('wallets').select('balance').eq('user_id', userId).maybeSingle()
        return { order, vouchers, newBalance: Number(wallet?.balance ?? 0), duplicate: true }
    }

    // ── In-app notification (best effort; the sale itself is already complete) ──
    waitUntil((db.from('notifications') as any).insert({
        user_id:    userId,
        title:      'Results Checker Voucher Purchased',
        message:    `${quantity}x ${type.name} voucher(s) ready. Ref: ${referenceCode}`,
        type:       'order_update',
        action_url: '/dashboard/results-checker',
    }).then(() => {}).catch((e: any) =>
        console.error('[RC Service] Notification insert error:', e)
    ))

    return { order, vouchers, newBalance: Number(data.new_balance), duplicate: false }
}
// ─── Shop Order Processing (webhook handler) ───────────────────────────────

/**
 * Resolves (and reconciliation-checks) the recruiter earning for an RC storefront sale at
 * confirmation/repair time. Shared by processRCShopOrder's main flow (after a winning CAS
 * claim) AND its replay-repair path (review finding I2) so a repair attempt reuses the exact
 * same ineligibility/pricing/reconciliation checks rather than a second copy that could drift
 * or double-credit.
 *
 * `frozenUnitCostBasis` is the per-unit cost basis the guest was actually quoted AT CHECKOUT
 * TIME, reconstructed from the already-persisted order row rather than a new column (review
 * finding I1 — no schema change): initialize/charge insert `unit_price` as
 * (subAgentUnitPrice-or-role-price + shopMarkup) and `shop_markup` as the shop's own markup
 * alone, so `unit_price - shop_markup` recovers the frozen per-unit cost basis exactly,
 * whether or not the sale was a sub-agent sale. Comparing that against the LIVE
 * resolveSubAgentRcCost result here catches a markup/role edit that landed between checkout
 * and this webhook — if the two disagree, pricing changed mid-flight, so no earning is
 * recorded (logged instead), never a re-computed amount that could over/under-credit the
 * recruiter.
 *
 * Returns null (and has already logged/audited) whenever no earning should be recorded —
 * not a sub, ineligible, pricing rejected, zero markup, or a reconciliation mismatch. Never
 * throws — safe to call from an idempotency/replay branch.
 */
async function resolveVerifiedRcSubEarning(
    db: any,
    ownerId: string,
    typeId: string,
    quantity: number,
    frozenUnitCostBasis: number,
    reference: string,
    earningShopId: string,
): Promise<{ recruiterId: string; amount: number } | null> {
    const subCtx = await resolveSubAgentContext(db, ownerId)
    if (!subCtx.isSub) return null

    if (!subCtx.effectiveActive) {
        console.error(`[RC Webhook] 🚨 INELIGIBLE SUB at completion: Ref=${reference} shop=${earningShopId} owner=${ownerId} — no recruiter earning recorded; guest fulfillment proceeds unaffected.`)
        await db.from('security_events').insert({
            event_type: 'rc_shop_ineligible_sub_no_earning',
            reference,
            shop_id: earningShopId,
            order_type: 'results_checker',
            detail: { owner_id: ownerId, reason: subCtx.inactiveReason ?? 'unknown' },
            created_at: new Date().toISOString(),
        }).catch((e: any) => console.error('[RC Webhook] security_events insert failed:', e))
        return null
    }

    const type = await getTypeById(typeId)
    if (!type) {
        console.error(`[RC Webhook] 🚨 TYPE NOT FOUND for sub-agent pricing: Ref=${reference} typeId=${typeId} — no recruiter earning recorded; guest fulfillment proceeds unaffected.`)
        return null
    }

    const subResult = await resolveSubAgentRcCost(db, ownerId, type, quantity)
    if (!subResult.ok) {
        console.error(`[RC Webhook] 🚨 SUB PRICING UNAVAILABLE at completion: Ref=${reference} owner=${ownerId} reason=${subResult.reason} — no recruiter earning recorded; guest fulfillment proceeds unaffected.`)
        await db.from('security_events').insert({
            event_type: 'rc_shop_sub_pricing_unavailable_no_earning',
            reference,
            shop_id: earningShopId,
            order_type: 'results_checker',
            detail: { owner_id: ownerId, reason: subResult.reason ?? 'unknown' },
            created_at: new Date().toISOString(),
        }).catch((e: any) => console.error('[RC Webhook] security_events insert failed:', e))
        return null
    }

    if (!(subResult.recruiterEarns > 0 && subResult.recruiterId)) return null

    // I1 reconciliation: live-resolved per-unit subCost vs. the FROZEN per-unit cost basis
    // captured at checkout. Rounded to 2dp tolerance for normal float rounding.
    const liveSubCost = Number(subResult.subCost)
    const frozen = Number(frozenUnitCostBasis)
    if (!Number.isFinite(frozen) || Math.abs(liveSubCost - frozen) > 0.01) {
        console.error(`[RC Webhook] 🚨 EARNING PRICE MISMATCH: Ref=${reference} shop=${earningShopId} owner=${ownerId} liveSubCost=${liveSubCost} frozenUnitCostBasis=${frozen} — pricing changed between checkout and confirmation; no recruiter earning recorded, guest fulfillment proceeds unaffected.`)
        await db.from('security_events').insert({
            event_type: 'rc_shop_earning_price_mismatch',
            reference,
            shop_id: earningShopId,
            order_type: 'results_checker',
            detail: { owner_id: ownerId, live_sub_cost: liveSubCost, frozen_unit_cost_basis: frozen },
            created_at: new Date().toISOString(),
        }).catch((e: any) => console.error('[RC Webhook] security_events insert failed:', e))
        return null
    }

    return { recruiterId: subResult.recruiterId, amount: subResult.recruiterEarns * quantity }
}

/**
 * Replay repair for a lost recordPendingSubAgentEarning write (review finding I2), mirroring
 * repairSubAgentEarning in lib/shop-order-processor.ts: the CAS-lost branch in
 * processRCShopOrder (claimed.length === 0) is the ONLY path a replayed webhook/status-poll
 * call reaches for an already-claiming order, so if the winning attempt's earning write
 * failed, this is the last chance to record it. Reuses resolveVerifiedRcSubEarning — the
 * SAME reconciliation-aware resolver the main flow uses — so a repair can never ALSO
 * silently overcredit off a stale price. Never throws.
 */
async function repairSubAgentRcEarning(db: any, existingOrder: any, reference: string): Promise<void> {
    try {
        const shopId: string | null = existingOrder?.shop_id ?? null
        if (!shopId) return

        const { data: shopOwnerRow, error: shopOwnerErr } = await db
            .from('shop_profiles')
            .select('owner_id')
            .eq('id', shopId)
            .maybeSingle()
        if (shopOwnerErr) {
            console.error(`[RC Webhook] replay repair: owner lookup error for ${reference}:`, shopOwnerErr)
            return
        }
        const ownerId: string | undefined = shopOwnerRow?.owner_id
        if (!ownerId) return

        const typeId = existingOrder?.type_id
        const quantity = Number(existingOrder?.quantity) || 1
        const frozenUnitCostBasis = Number(existingOrder?.unit_price) - Number(existingOrder?.shop_markup)

        const earning = await resolveVerifiedRcSubEarning(db, ownerId, typeId, quantity, frozenUnitCostBasis, reference, shopId)
        if (!earning) return

        const result = await recordPendingSubAgentEarning(db, {
            orderReference: reference,
            orderTable: 'results_checker_orders',
            recruiterId: earning.recruiterId,
            subUserId: ownerId,
            amount: earning.amount,
        })
        if (!result.success) {
            console.error(`[RC Webhook] replay repair FAILED for ${reference}: ${result.message}`)
        }
    } catch (e) {
        console.error(`[RC Webhook] replay repair threw for ${reference}:`, e)
    }
}

/**
 * Pays the shop owner's markup for a PAID results-checker order. Values come from the server
 * created order row, never from Paystack metadata. The RPC is idempotent on the reference, so
 * calling it again on every replay is safe and is how a failed first attempt gets repaired.
 * A failure is logged and recorded as a security event so it cannot vanish. Never throws.
 */
async function creditRcShopProfit(db: any, order: any, reference: string): Promise<void> {
    try {
        const shopId: string | null = order?.shop_id ?? null
        const markup = Number(order?.shop_markup) || 0
        const qty = Number(order?.quantity) || 1
        if (!shopId || markup <= 0) return
        const { data, error } = await db.rpc('credit_shop_ussd_profit', {
            p_shop_id:     shopId,
            p_profit:      markup * qty,
            p_ussd_ref:    `RC-SHOP-CREDIT-${reference}`,
            p_description: `RC sale: ${qty}x ${order?.type_name || 'Voucher'}`,
        })
        if (error || data?.success === false) {
            const message = error?.message ?? data?.message ?? null
            console.error(`[RC Webhook] Shop profit credit failed for ${reference}:`, message)
            await db.from('security_events').insert({
                event_type: 'rc_profit_credit_failed',
                reference,
                shop_id: shopId,
                order_type: 'results_checker',
                detail: { rpc_message: message },
            }).then(({ error: e }: any) => { if (e) console.error('[RC Webhook] security_events insert failed:', e) })
        }
    } catch (e) {
        console.error(`[RC Webhook] Shop profit credit threw for ${reference}:`, e)
    }
}

/**
 * Processes a successful Paystack payment for an RC storefront order.
 * Called by the webhook when reference starts with 'RC-'.
 * Mirrors processShopOrder from lib/shop-order-processor.ts.
 */
export async function processRCShopOrder(
    reference: string,
    metadata: {
        rc_order_id?: string
        type_id?: string
        quantity?: number
        shop_id?: string
        shop_name?: string
        guest_phone?: string
        guest_email?: string
        unit_price?: number
        shop_markup?: number
        subtotal?: number
        paystack_fee?: number
        total_charged?: number
        cost_price_at_time?: number
        type_name?: string
    },
    paidAmountKobo: number
): Promise<{ success: boolean; error?: string; orderId?: string; isDuplicate?: boolean }> {
    if (!hasProviderAmount(paidAmountKobo)) {
        console.error(`[RC Webhook] Amount missing for ${reference}; leaving it for the next webhook or reconciliation run`)
        return { success: false, error: AMOUNT_UNVERIFIED_ERROR }
    }

    const supabase = createServerClient()
    const db = supabase as any

    try {
        // 1. Idempotency check
        const { data: existingOrder } = await db
            .from('results_checker_orders')
            .select('id, status, payment_status, total_paid, shop_id, shop_markup, unit_price, quantity, type_id, type_name')
            .eq('reference_code', reference)
            .maybeSingle()

        if (existingOrder?.payment_status === 'completed') {
            console.log(`[RC Webhook] Already processed: ${reference}`)
            // Replay repair (review finding I2): a LATER replay (delayed Paystack webhook
            // retry, cron re-verify, admin manual-verify) lands here rather than the
            // claimed.length===0 branch below, which only catches a replay that arrives
            // within the same race window as the winning attempt. This branch is equally a
            // dead end for any earning write the winning attempt lost, so it needs the same
            // repair call — same function, same reconciliation-aware resolver, never a
            // second copy.
            await repairSubAgentRcEarning(db, existingOrder, reference)
                .catch((e: any) => console.error('[RC Webhook] replay repair threw:', e))
            // The shop credit is retried on every replay: if the first attempt failed, this is
            // the only chance to pay the owner. Safe to repeat, the credit is keyed on the reference.
            await creditRcShopProfit(db, existingOrder, reference)
            return { success: true, orderId: existingOrder.id, isDuplicate: true }
        }

        // 2. Amount verification — the expected price MUST come from the
        // server-created order row, NEVER from client-supplied Paystack metadata.
        // A9: the order row is always inserted at /results-checker/initialize with
        // a server-computed total_paid BEFORE Paystack is called, so by webhook
        // time it exists. The old code fell back to metadata.total_charged when
        // total_paid was absent — a value a tampered init could lower to underpay.
        // If there is no server price we refuse rather than trust the client.
        // (total_paid is numeric → PostgREST may return it as a string, so coerce.)
        const serverPrice = existingOrder?.total_paid != null ? Number(existingOrder.total_paid) : NaN
        if (!Number.isFinite(serverPrice) || serverPrice <= 0) {
            console.error(`[RC Webhook] 🚨 NO SERVER PRICE: Ref=${reference} — order row missing or total_paid null; refusing to trust client metadata`)
            return { success: false, error: 'ORDER_PRICE_NOT_FOUND' }
        }
        const expectedKobo = Math.round(serverPrice * 100)
        const diff = Math.abs(paidAmountKobo - expectedKobo)
        if (diff > 5) {
            console.error(`[RC Webhook] 🚨 AMOUNT MISMATCH: Ref=${reference} Paid=${paidAmountKobo} Expected=${expectedKobo}`)
            return { success: false, error: 'AMOUNT_MISMATCH' }
        }

        // 3. Resolve the pending order
        let orderId = existingOrder?.id || metadata.rc_order_id
        if (!orderId) {
            console.error(`[RC Webhook] Order not found for reference: ${reference}`)
            return { success: false, error: 'ORDER_NOT_FOUND' }
        }

        // 4. ATOMIC CLAIM — flip pending→completed exactly once. The Paystack webhook AND the
        // charge status-poll both call this within ~1s of MoMo approval (the normal path); a plain
        // read-gate (step 1) let BOTH pass and assign DIFFERENT voucher batches (customer gets 2×
        // PINs; the orphan batch is sold against no order = inventory loss). CAS so only the winner
        // proceeds — mirrors the transfer.* claim in the Paystack webhook. Also guards the verify
        // cron + admin manual-verify entry points.
        const { data: claimed } = await db.from('results_checker_orders')
            .update({ payment_status: 'completed', updated_at: new Date().toISOString() })
            .eq('id', orderId)
            .neq('payment_status', 'completed')
            .select('id')
        if (!claimed || claimed.length === 0) {
            console.log(`[RC Webhook] ${reference} claimed concurrently — skipping duplicate fulfillment`)
            // Replay repair (review finding I2): this is the ONLY path a losing/replayed
            // caller reaches — if the winning attempt's earning write failed, retry it here.
            await repairSubAgentRcEarning(db, existingOrder, reference)
                .catch((e: any) => console.error('[RC Webhook] replay repair threw:', e))
            await creditRcShopProfit(db, existingOrder, reference)
            return { success: true, orderId, isDuplicate: true }
        }

        // 4b. Credit the shop owner's markup to their shop wallet (idempotent on ref).
        // Storefront RC sales previously credited NOBODY — only the USSD RC path + data sales
        // did. Reuse credit_shop_ussd_profit ("for RC orders with no shop_orders row"). Values
        // come from the server-created order row (never client metadata), like the amount check.
        // Runs before the backorder return below so the owner is paid at confirmation regardless
        // of stock; the RPC's UNIQUE ussd_ref makes repeat calls (webhook + status poll) safe.
        await creditRcShopProfit(db, existingOrder, reference)

        // 4c. Resolve type/qty from the SERVER order row NOW (moved up from what was step 5,
        // which otherwise re-derived these fresh right before voucher assignment) — never client
        // Paystack metadata (a replayed/tampered init could mismatch them to over-fulfill) — so
        // both the sub-agent earning write below and the eventual assignment call use the exact
        // same values.
        const typeId = (existingOrder as any)?.type_id ?? metadata.type_id
        const quantity = Number((existingOrder as any)?.quantity ?? metadata.quantity) || 1

        // 4d. Sub-agent recruiter earning (Plan 2c, Task 4). MUST land here: after the CAS claim
        // above succeeds (so this can never run twice, regardless of which branch the order
        // takes below) and strictly BEFORE the real status:'completed' UPDATE (step 6 below, and
        // the backorder branch's payment_status-only update inside step 5) — that UPDATE is what
        // the SQL trigger (built in an earlier plan) watches to credit the recruiter's wallet. If
        // this write hasn't landed by then, the trigger fires against an empty ledger and the
        // recruiter's commission is lost silently, with no error visible anywhere. Placed ONCE,
        // ahead of the backorder/normal-fulfillment branch split, so neither branch can skip it
        // and neither can double-write it.
        //
        // Unlike Tasks 1/3 (checkout-time, before Paystack captures payment — safe to refuse the
        // sale outright) and unlike lib/shop-afa-order-processor.ts's own ineligible-sub guard
        // (which still runs before ITS order row is created and can safely block/refund the
        // guest), by this point the guest has ALREADY PAID and this RC order row already exists
        // as claimed/completing. Blocking here would strand a paying customer over an internal
        // recruiter-crediting problem that is not their fault. So a sub-agent pricing failure or
        // an ineligible/suspended recruiter chain found here records NO earning, logs loudly via
        // security_events, and lets voucher fulfillment proceed normally below — this is a
        // recruiter-earning-write failure, not a reason to strand the guest's vouchers.
        const earningShopId: string | null = (existingOrder as any)?.shop_id ?? metadata.shop_id ?? null
        if (earningShopId) {
            const { data: shopOwnerRow, error: shopOwnerErr } = await db
                .from('shop_profiles')
                .select('owner_id')
                .eq('id', earningShopId)
                .maybeSingle()
            // m1: a transient DB error here previously failed open silently (skipped the whole
            // guard AND the earning with no log). Not a behavior change — still proceeds with
            // ownerId undefined below — just now visible.
            if (shopOwnerErr) console.error(`[RC Webhook] shop owner lookup error for ${reference}:`, shopOwnerErr)
            const ownerId: string | undefined = (shopOwnerRow as any)?.owner_id

            if (ownerId) {
                // I1: frozen per-unit cost basis reconstructed from the persisted order row —
                // see resolveVerifiedRcSubEarning's doc comment for why this is exact, not an
                // approximation, and needs no new column.
                const frozenUnitCostBasis = Number((existingOrder as any)?.unit_price) - Number((existingOrder as any)?.shop_markup)
                const earning = await resolveVerifiedRcSubEarning(db, ownerId, typeId, quantity, frozenUnitCostBasis, reference, earningShopId)
                if (earning) {
                    await recordPendingSubAgentEarning(db, {
                        orderReference: reference,
                        orderTable: 'results_checker_orders',
                        recruiterId: earning.recruiterId,
                        subUserId: ownerId,
                        amount: earning.amount,
                    }).catch((e) => console.error('[RC Webhook] recordPendingSubAgentEarning threw:', e))
                }
            }
        }

        // 5. Attempt voucher assignment — type/qty resolved above (step 4c).
        const { data: vouchers, error: assignError } = await db
            .rpc('assign_results_checker_vouchers', {
                p_type_id:  typeId,
                p_quantity: quantity,
                p_order_id: orderId,
            })

        if (assignError || !vouchers || vouchers.length === 0) {
            // Backorder: payment done but no stock — keep pending for auto-fulfill on upload
            console.warn(`[RC Webhook] Backorder created for ${reference} — no stock available`)
            await db.from('results_checker_orders')
                .update({ status: 'pending', payment_status: 'completed', updated_at: new Date().toISOString() })
                .eq('id', orderId)
            return { success: true, orderId }
        }

        // 6. Finalize
        await db.rpc('finalize_results_checker_sale', {
            p_order_id: orderId,
            p_user_id:  null,
        })

        const inventoryIds: string[] = vouchers.map((v: RCVoucher) => v.id)

        await db.from('results_checker_orders')
            .update({
                status:        'completed',
                payment_status:'completed',
                inventory_ids: inventoryIds,
                fulfilled_at:  new Date().toISOString(),
                updated_at:    new Date().toISOString(),
            })
            .eq('id', orderId)

        // 7. Deliver vouchers (non-blocking)
        if (metadata.guest_phone || metadata.guest_email) {
            const { deliverVouchers } = await import('./results-checker-notification-service')
            const orderForDelivery = {
                id:             orderId,
                reference_code: reference,
                type_name:      metadata.type_name || '',
                quantity,
                customer_phone: metadata.guest_phone || null,
                customer_email: metadata.guest_email || null,
                // Feature-wave5 Task 2: shop_id must flow through so deliverVouchers can
                // resolve the shop's approved sender — this is a guest shop RC purchase
                // (Paystack webhook), so there is no user_id to fall back to.
                shop_id:        (existingOrder as any)?.shop_id ?? metadata.shop_id ?? null,
            }
            deliverVouchers(orderForDelivery as any, vouchers as RCVoucher[])
                .catch((e: any) => console.error('[RC Webhook] Delivery error:', e))
        }

        return { success: true, orderId }
    } catch (err) {
        console.error('[RC Webhook] processRCShopOrder error:', err)
        return { success: false, error: 'INTERNAL_ERROR' }
    }
}

// ─── Backorder Auto-Fulfillment ────────────────────────────────────────────

/**
 * Called non-blocking after admin uploads new inventory.
 * Finds pending+paid RC orders for a type and fulfills them FIFO.
 */
export async function fulfillPendingRCOrders(typeId: string): Promise<void> {
    const supabase = createServerClient()
    const db = supabase as any

    const { data: pendingOrders } = await db
        .from('results_checker_orders')
        .select('*')
        .eq('type_id', typeId)
        .eq('status', 'pending')
        .eq('payment_status', 'completed')
        .order('created_at', { ascending: true })

    if (!pendingOrders || pendingOrders.length === 0) return

    for (const order of pendingOrders) {
        try {
            // Pre-assignment guard: verify order is still pending before locking
            const { data: currentOrder } = await db
                .from('results_checker_orders')
                .select('status')
                .eq('id', order.id)
                .single()
                
            if (!currentOrder || currentOrder.status !== 'pending') {
                console.log(`[RC Backorder] Order ${order.id} is no longer pending. Skipping.`)
                continue
            }

            const { data: vouchers, error: assignError } = await db
                .rpc('assign_results_checker_vouchers', {
                    p_type_id:  typeId,
                    p_quantity: order.quantity,
                    p_order_id: order.id,
                })

            if (assignError || !vouchers || vouchers.length === 0) {
                // Not enough stock for this order yet or assignment failed — skip this order, don't break the queue
                console.log(`[RC Backorder] Assignment failed/insufficient stock for order ${order.id}. Skipping. Error:`, assignError)
                continue
            }

            await db.rpc('finalize_results_checker_sale', {
                p_order_id: order.id,
                p_user_id:  order.user_id || null,
            })

            const inventoryIds: string[] = vouchers.map((v: RCVoucher) => v.id)

            await db.from('results_checker_orders')
                .update({
                    status:        'completed',
                    inventory_ids: inventoryIds,
                    fulfilled_at:  new Date().toISOString(),
                    updated_at:    new Date().toISOString(),
                })
                .eq('id', order.id)

            // Deliver
            const { deliverVouchers } = await import('./results-checker-notification-service')
            deliverVouchers(order as RCOrder, vouchers as RCVoucher[])
                .catch((e: any) => console.error('[RC Backorder] Delivery error:', e))

        } catch (err) {
            console.error(`[RC Backorder] Failed to fulfill order ${order.id}:`, err)
        }
    }
}

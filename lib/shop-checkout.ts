// lib/shop-checkout.ts
// Single-source pricing + validation for shop storefront checkouts (data, airtime, mashup).
// Used by both /api/shop/initialize (redirect/inline-card) and /api/shop/charge (native MoMo)
// so the charged amount is computed identically and the client can never set the price.

import crypto from 'crypto'
import { getAdminOOSNetworks, mergeOOS, isNetworkOOS } from '@/lib/network-stock'
import { resolveOwnerCost } from '@/lib/pricing/cost-basis'
import { roleFeeSettingKeys, resolveRoleFeeSetting } from '@/lib/pricing/shop-fee-resolver'
import { resolveSubAgentContext } from '@/lib/sub-agent-account'
import { resolveSubAgentDataCost } from '@/lib/sub-agent-data-pricing'
import { parseSettingNumber } from '@/lib/paystack-fees'
import { checkRecipientNetwork, validateGhanaianPhone } from '@/lib/phone-validation'

export interface ShopCheckoutInput {
    shopSlug: string
    packageId?: string
    guestPhone: string
    guestEmail?: string
    orderType?: 'data' | 'airtime' | 'mashup'
    network?: string
    amount?: number | string
    useExactAmount?: boolean
    bundlePreference?: string
    /** Buyer confirmed the recipient number was ported to the selected network. */
    portedConfirmed?: boolean
}

/**
 * Passed by server code only, never read from a request body: the web routes hand their raw body
 * to computeShopCheckout, so a flag on the body could be set by any caller.
 */
export interface ShopCheckoutOptions {
    /** 'ussd' adds the admin's USSD fee to a data sale. */
    channel?: 'ussd'
}

export interface ShopCheckoutResult {
    ok: true
    shop: any
    cleanPhone: string
    validatedGuestEmail: string | null
    totalAmountPesewas: number
    metadataPayload: Record<string, any>
    pkgNetwork: string
    pkgSize: string
    ownerRole: string
}
export interface ShopCheckoutError {
    ok: false
    status: number
    error: string
    contact?: { phone?: string; whatsapp?: string; email?: string }
    /** Set on a recipient-number rejection so the UI can offer the "it's ported" confirmation. */
    code?: 'INVALID_PREFIX' | 'NETWORK_MISMATCH'
    actualNetwork?: string | null
}

/** The networks a storefront airtime order can target (mashup is always MTN). */
export const AIRTIME_NETWORKS = ['MTN', 'Telecel', 'AT'] as const

const DEFAULT_MASHUP_SHOP_FEE_PERCENT = 1

/**
 * Shop-level mashup markup %. NULL/unset means "use the default"; an explicit 0 means
 * "deliberately no markup" and must stay 0 — the old `parseFloat(x || 1)` silently turned a
 * saved 0% into 1%. Shared with lib/shop-order-processor.ts so checkout and settlement
 * can never disagree on the fee.
 */
export function resolveMashupShopFee(raw: unknown): number {
    if (raw === null || raw === undefined || raw === '') return DEFAULT_MASHUP_SHOP_FEE_PERCENT
    const n = parseFloat(String(raw))
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MASHUP_SHOP_FEE_PERCENT
}

export function sanitizeForPaystack(text: string): string {
    // Paystack metadata DB is 3-byte UTF-8; 4-byte emoji silently truncate the JSON.
    return text.replace(/[\u{10000}-\u{10FFFF}]/gu, '').trim()
}

/** The shop Paystack fee percent every shop starts from, when no setting says otherwise. */
export const DEFAULT_SHOP_PAYSTACK_FEE_PERCENT = 1.95

/**
 * The USSD fee percent from the admin's saved value. A fee that was never saved (or is not a
 * valid percent) falls back to `fallback`; a saved 0 is a deliberate "no USSD fee" and stays 0.
 */
export function resolveUssdFeePercent(raw: unknown, fallback: number): number {
    if (raw === null || raw === undefined || raw === '') return fallback
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** The USSD fee on one amount, to the pesewa, the same way the Paystack fee is rounded. */
export function ussdFeeOf(amount: number, percent: number): number {
    return Math.round(amount * (percent / 100) * 100) / 100
}

/**
 * The admin's USSD fee percent. Always read from the DB, never from a request. Unless the admin
 * has saved one, it follows the global shop Paystack fee, the fee a storefront sale already carries.
 */
export async function readUssdFeePercent(db: any): Promise<number> {
    const [{ data: saved, error: savedError }, { data: rows, error: rowsError }] = await Promise.all([
        db.from('admin_settings').select('value').eq('key', 'ussd_fee_percent').maybeSingle(),
        db.from('shop_global_settings').select('key, value').in('key', roleFeeSettingKeys('customer', 'shop_paystack_fee_percent')),
    ])
    // A failed read must stop the sale, not quietly charge the default to an admin who saved 0.
    if (savedError || rowsError) throw new Error(`USSD fee unavailable: ${(savedError ?? rowsError).message}`)
    const map: Record<string, string> = {}
    for (const row of (rows || [])) map[row.key] = row.value
    const fallback = resolveRoleFeeSetting(map, 'customer', 'shop_paystack_fee_percent', DEFAULT_SHOP_PAYSTACK_FEE_PERCENT)
    return resolveUssdFeePercent(saved?.value, fallback)
}

/**
 * What a buyer pays for one data bundle: the shop's price plus the Paystack fee, plus the USSD fee
 * on a USSD sale. Checkout, the order processor and the USSD bundle list all use this, so what the
 * caller sees, what is charged and what is verified can never differ.
 */
export function shopDataTotal(sellingPrice: number, paystackPercent: number, ussdPercent = 0) {
    const paystackFee = Math.round(sellingPrice * (paystackPercent / 100) * 100) / 100
    const ussdFee = ussdFeeOf(sellingPrice, ussdPercent)
    return { paystackFee, ussdFee, totalPesewas: Math.round((sellingPrice + paystackFee + ussdFee) * 100) }
}

/** The shop's Paystack fee percent (same resolution as checkout) and, for USSD, the admin USSD fee. */
export async function resolveShopDataFees(db: any, shopId: string, includeUssd: boolean) {
    const { data: shop } = await db
        .from('shop_profiles')
        .select('paystack_fee_percent, owner:users!shop_profiles_owner_id_fkey(role)')
        .eq('id', shopId)
        .maybeSingle()
    const ownerRole = shop?.owner?.role || 'customer'
    const { data: rows } = await db
        .from('shop_global_settings')
        .select('key, value')
        .in('key', roleFeeSettingKeys(ownerRole, 'shop_paystack_fee_percent'))
    const map: Record<string, string> = {}
    for (const row of (rows || [])) map[row.key] = row.value
    return {
        paystackPercent: resolveRoleFeeSetting(map, ownerRole, 'shop_paystack_fee_percent', 1.95, shop?.paystack_fee_percent),
        ussdPercent: includeUssd ? await readUssdFeePercent(db) : 0,
    }
}

/**
 * White-labelled synthetic email for guests who supply no email (or an invalid one).
 * Format: <phone>-<5 random letters>@gmail.com. We use gmail.com because it has real MX
 * records and is universally accepted by Paystack's live Charge AND Inline (card) APIs —
 * our own capozygh.com / shop.* domains are mail-less and get rejected, which 502'd
 * empty-email MoMo charges and blocked the card popup. Deliberately carries no shop name
 * or other shop-identifying text — the synthetic address must not leak which storefront
 * a guest bought from. The random suffix keeps it unique per attempt. Used by BOTH
 * /api/shop/charge (MoMo) and /api/shop/initialize (card).
 */
export function buildGuestEmail(phone: string): string {
    const cleanPhone = (phone || '').replace(/\D/g, '') || 'guest'
    const letters = Array.from({ length: 5 }, () => String.fromCharCode(97 + crypto.randomInt(0, 26))).join('') // 5 random lowercase letters
    return `${cleanPhone}-${letters}@gmail.com`
}

/**
 * Validate + price a shop checkout. `db` is a service-role server client.
 * Does NOT call Paystack and does NOT create any DB rows — pure computation.
 */
export async function computeShopCheckout(db: any, body: ShopCheckoutInput, options: ShopCheckoutOptions = {}): Promise<ShopCheckoutResult | ShopCheckoutError> {
    const {
        shopSlug, packageId, guestPhone, guestEmail, orderType, network, amount, useExactAmount, bundlePreference,
    } = body

    if (!shopSlug || !guestPhone) return { ok: false, status: 400, error: 'Missing required fields' }

    if ((orderType === 'airtime' || orderType === 'mashup') && (!network || !amount)) {
        return { ok: false, status: 400, error: 'Missing airtime/mashup fields' }
    } else if (orderType !== 'airtime' && orderType !== 'mashup' && !packageId) {
        return { ok: false, status: 400, error: 'Missing package identifier' }
    }
    if (orderType === 'mashup' && network !== 'MTN') {
        return { ok: false, status: 400, error: 'MTN Mashup is only available for MTN' }
    }
    const resolvedBundlePreference = orderType === 'mashup'
        ? (['balanced', 'data', 'voice'].includes(String(bundlePreference)) ? bundlePreference : 'balanced')
        : null

    let validatedGuestEmail: string | null = null
    if (guestEmail && typeof guestEmail === 'string' && guestEmail.trim()) {
        const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/
        if (emailRegex.test(guestEmail.trim()) && guestEmail.trim().length <= 254) {
            validatedGuestEmail = guestEmail.trim().toLowerCase()
        }
    }

    if (typeof shopSlug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/.test(shopSlug)) {
        return { ok: false, status: 400, error: 'Invalid shop identifier' }
    }
    if (orderType !== 'airtime' && orderType !== 'mashup' && (typeof packageId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(packageId))) {
        return { ok: false, status: 400, error: 'Invalid package identifier' }
    }
    if (typeof guestPhone !== 'string') return { ok: false, status: 400, error: 'Invalid phone number' }
    const cleanPhone = guestPhone.replace(/\s+/g, '')
    if (!/^(0\d{9}|233\d{9})$/.test(cleanPhone)) {
        return { ok: false, status: 400, error: 'Invalid phone number. Use format: 0XXXXXXXXX or 233XXXXXXXXX' }
    }
    // Every storefront order needs a real MTN/Telecel/AT number. For airtime and mashup the
    // number must also be on the selected network unless the buyer confirmed it was ported.
    // (Data is checked below, once the package's network is known.)
    const portedConfirmed = body.portedConfirmed === true
    if (orderType === 'airtime' || orderType === 'mashup') {
        const net = checkRecipientNetwork(cleanPhone, String(network), { portedConfirmed })
        if (!net.ok) return { ok: false, status: 400, error: net.message, code: net.code, actualNetwork: net.actualNetwork }
    } else if (!validateGhanaianPhone(cleanPhone).isValid) {
        return { ok: false, status: 400, error: 'This number does not belong to MTN, Telecel or AT. Check it and try again.', code: 'INVALID_PREFIX', actualNetwork: null }
    }

    const { data: shop, error: shopError } = await db
        .from('shop_profiles')
        .select(`
            id, shop_name, shop_slug, owner_id, approval_status, is_active,
            fulfillment_mode, paystack_fee_percent, owner_phone, owner_email, whatsapp_number,
            airtime_fee_mtn, airtime_fee_telecel, airtime_fee_at, mashup_fee_percent,
            utilities_enabled,
            owner:users!shop_profiles_owner_id_fkey(role, email, dealer_expires_at, agent_expires_at)
        `)
        .eq('shop_slug', shopSlug)
        .single()

    if (shopError || !shop) return { ok: false, status: 404, error: 'Shop not found' }

    const ownerRole = shop.owner?.role || 'customer'
    // SECURITY: the contact block is returned to an unauthenticated caller, so it must only
    // ever carry the shop's PUBLIC contact fields. `shop.owner?.email` is the owner's account
    // login email (users.email) — never expose that; `owner_email` is the contact address
    // the owner chose to publish on the storefront.
    if (shop.approval_status !== 'approved' || !shop.is_active || !['customer', 'agent', 'dealer', 'subagent', 'admin', 'sub-admin'].includes(shop.owner?.role)) {
        return {
            ok: false, status: 403, error: 'This shop is not currently active',
            contact: { phone: shop.owner_phone, whatsapp: shop.whatsapp_number, email: shop.owner_email },
        }
    }

    // Sub-agent storefront gates (spec §5.1): eligibility is evaluated LIVE on every
    // checkout — membership active + recruiter currently eligible.
    // Subs may sell all four product types: data via the sub-agent markup tables
    // (resolveSubAgentDataCost below), airtime/mashup/utility at zero required
    // recruiter markup via the existing shop-level fee mechanism (shop's own
    // airtime_fee_*/mashup_fee_percent columns plus an admin fee keyed on
    // `${network}_${ownerRole}`, which resolves to 0 for any role without a
    // matching settings key) — no sub-specific pricing logic needed there.
    const subCtx = await resolveSubAgentContext(db, shop.owner_id)
    if (subCtx.isSub && !subCtx.effectiveActive) {
        return {
            ok: false, status: 403, error: 'This shop is not currently active',
            contact: { phone: shop.owner_phone, whatsapp: shop.whatsapp_number, email: shop.owner_email },
        }
    }

    const { data: settingsRows } = await db
        .from('admin_settings')
        .select('key, value')
        .in('key', [
            'shop_feature_enabled', 'storefront_airtime_enabled', 'storefront_mashup_enabled',
            'airtime_enabled_mtn', 'airtime_enabled_telecel', 'airtime_enabled_at',
            'mashup_enabled_mtn', 'mashup_enabled_telecel', 'mashup_enabled_at',
            'airtime_min_amount_customer', 'airtime_max_amount_customer',
            'mashup_min_amount_customer', 'mashup_max_amount_customer',
            'airtime_fee_mtn_customer', 'airtime_fee_mtn_agent', 'airtime_fee_mtn_dealer',
            'airtime_fee_telecel_customer', 'airtime_fee_telecel_agent', 'airtime_fee_telecel_dealer',
            'airtime_fee_at_customer', 'airtime_fee_at_agent', 'airtime_fee_at_dealer',
            'mashup_fee_mtn_customer', 'mashup_fee_mtn_agent', 'mashup_fee_mtn_dealer',
        ])
    const settings: Record<string, string> = {}
    for (const row of (settingsRows || [])) settings[row.key] = row.value

    const { data: paystackFeeRows } = await db
        .from('shop_global_settings')
        .select('key, value')
        .in('key', roleFeeSettingKeys(ownerRole, 'shop_paystack_fee_percent'))
    const paystackFeeMap: Record<string, string> = {}
    for (const row of (paystackFeeRows || [])) paystackFeeMap[row.key] = row.value

    if (settings.shop_feature_enabled === 'false') return { ok: false, status: 503, error: 'Shop feature is currently disabled' }

    let totalAmount = 0, sellingPrice = 0, costPrice = 0, profit = 0
    let metadataPayload: any = {}, pkgNetwork = '', pkgSize = ''

    if (orderType === 'airtime' || orderType === 'mashup') {
        if (orderType === 'airtime' && settings.storefront_airtime_enabled === 'false') return { ok: false, status: 503, error: 'Airtime purchase is disabled' }
        if (orderType === 'mashup' && settings.storefront_mashup_enabled !== 'true') return { ok: false, status: 503, error: 'Mashup purchase is disabled' }
        // `network` is caller-supplied; it is interpolated into admin_settings keys and stored on
        // the order, so it must be one of the real storefront networks (a non-string would also
        // throw on .toLowerCase() below and surface as a 500).
        if (orderType === 'airtime' && !(typeof network === 'string' && (AIRTIME_NETWORKS as readonly string[]).includes(network))) {
            return { ok: false, status: 400, error: 'Invalid network' }
        }
        const effectiveNetwork = orderType === 'mashup' ? 'MTN' : (network as string)
        if (settings[`airtime_enabled_${effectiveNetwork.toLowerCase()}`] === 'false') return { ok: false, status: 503, error: `${effectiveNetwork} ${orderType === 'mashup' ? 'Mashup' : 'airtime'} is disabled` }
        // Mashup carries its own per-network kill-switch (mashup_enabled_<net>) independent of
        // airtime_enabled_<net> — an admin can disable Mashup on a network without touching plain
        // airtime. Checked in addition to (not instead of) airtime_enabled_mtn above, since Mashup
        // still rides the same MTN rail for delivery.
        if (orderType === 'mashup' && settings[`mashup_enabled_${effectiveNetwork.toLowerCase()}`] === 'false') return { ok: false, status: 503, error: `${effectiveNetwork} Mashup is disabled` }

        const numAmount = parseFloat(amount as string)
        const minAmount = orderType === 'mashup'
            ? parseFloat(settings.mashup_min_amount_customer || '1')
            : parseFloat(settings.airtime_min_amount_customer || '1')
        const maxAmount = orderType === 'mashup'
            ? parseFloat(settings.mashup_max_amount_customer || '500')
            : parseFloat(settings.airtime_max_amount_customer || '500')
        if (isNaN(numAmount) || numAmount <= 0 || numAmount < minAmount || numAmount > maxAmount) return { ok: false, status: 400, error: 'Invalid airtime amount' }

        const shopFeeKey = `airtime_fee_${effectiveNetwork.toLowerCase()}`
        const shopFee = orderType === 'mashup' ? resolveMashupShopFee((shop as any).mashup_fee_percent) : parseFloat((shop as any)[shopFeeKey] || 0)
        const feePrefix = orderType === 'mashup' ? 'mashup' : 'airtime'
        const adminFee = parseFloat(settings[`${feePrefix}_fee_${effectiveNetwork.toLowerCase()}_${ownerRole}`] || '0')
        if (shopFee + adminFee > 10) return { ok: false, status: 503, error: `${orderType === 'mashup' ? 'Mashup' : 'Airtime'} is temporarily unavailable (Fee cap exceeded). Please contact the shop owner.` }

        const totalFeeMultiplier = (shopFee + adminFee) / 100
        const feeAmount = numAmount * totalFeeMultiplier
        let actualAirtimeAmount = numAmount
        // A USSD sale adds the admin's USSD fee on top, outside the shop/admin fee cap above.
        // Only an exact-amount sale carries it: that is the only kind USSD sells.
        const ussdPercent = options.channel === 'ussd' && useExactAmount ? await readUssdFeePercent(db) : 0
        const ussdFee = ussdFeeOf(numAmount, ussdPercent)
        if (useExactAmount) {
            totalAmount = Math.round((numAmount + feeAmount + ussdFee) * 100)
        } else {
            totalAmount = Math.round(numAmount * 100)
            actualAirtimeAmount = Math.max(0, numAmount - feeAmount)
        }
        if (actualAirtimeAmount < minAmount) return { ok: false, status: 400, error: `The combined fees are too high for this amount. The minimum airtime deliverable is GHS ${minAmount}.` }

        profit = actualAirtimeAmount > 0 ? actualAirtimeAmount * (shopFee / 100) : 0
        sellingPrice = actualAirtimeAmount; costPrice = actualAirtimeAmount; pkgNetwork = effectiveNetwork
        pkgSize = orderType === 'mashup' ? `GHS ${actualAirtimeAmount.toFixed(2)} Mashup Bundle` : `GHS ${actualAirtimeAmount.toFixed(2)} Airtime`
        metadataPayload = {
            order_type: orderType, network: effectiveNetwork, package_size: pkgSize,
            airtime_amount: actualAirtimeAmount, selling_price: actualAirtimeAmount, cost_price: actualAirtimeAmount,
            profit, fee_amount: feeAmount, use_exact_amount: !!useExactAmount, original_amount: numAmount,
            bundle_preference: resolvedBundlePreference,
            // The percent that was charged, so a fee change between the prompt and the webhook does
            // not strand a paid order. The processor recomputes the total from the DB.
            ...(options.channel === 'ussd' ? { ussd_fee: ussdFee, ussd_fee_percent: ussdPercent } : {}),
        }
    } else {
        const { data: pkg } = await db.from('data_packages').select('*').eq('id', packageId).eq('is_available', true).single()
        if (!pkg) return { ok: false, status: 404, error: 'Package not found or unavailable' }

        // A bundle only works on its own carrier (AT iShare / BigTime = AirtelTigo), unless the
        // buyer confirmed the number was ported to it.
        const dataNet = checkRecipientNetwork(cleanPhone, pkg.network, { portedConfirmed })
        if (!dataNet.ok) return { ok: false, status: 400, error: dataNet.message, code: dataNet.code, actualNetwork: dataNet.actualNetwork }

        // Per-network out-of-stock guard (admin ∪ this shop). Pre-charge.
        const adminOOS = await getAdminOOSNetworks(db)
        const { data: shopStock } = await db.from('shop_profiles').select('oos_networks').eq('id', shop.id).maybeSingle()
        if (isNetworkOOS(mergeOOS(adminOOS, shopStock?.oos_networks), pkg.network)) {
            return { ok: false, status: 409, error: `${pkg.network} is out of stock at the moment` }
        }

        const { data: shopPrice } = await db.from('shop_pricing').select('selling_price').eq('shop_id', shop.id).eq('package_id', packageId).maybeSingle()
        // Sub shops may have NO row for a package (zero-markup default): they sell at the
        // Lead's wholesale sub_price and earn 0. Normal shops must have priced the package.
        if (!shopPrice && !subCtx.isSub) return { ok: false, status: 404, error: 'Package not available in this shop' }

        let subRecruiterId: string | null = null
        let subRecruiterEarns: number | null = null

        if (subCtx.isSub) {
            const resolved = await resolveSubAgentDataCost(db, shop.owner_id, packageId!, pkg, 'data')
            if (!resolved.ok) {
                // NEVER surface resolved.reason to a storefront visitor (spec §11) — it would
                // let a caller infer something about the recruiter relationship.
                console.error(`[ShopCheckout] sub cost unresolvable: ${resolved.reason} (shop ${shop.id}, pkg ${packageId})`)
                return { ok: false, status: 400, error: 'Package not available in this shop' }
            }

            // The leaf sells at its own retail price, or at cost when it has set none
            // (the no-markup default keeps the catalog sellable).
            sellingPrice = shopPrice ? parseFloat(shopPrice.selling_price) : resolved.subCost
            costPrice = resolved.subCost
            profit = sellingPrice - costPrice
            if (sellingPrice <= 0 || profit < 0) {
                // Zero profit is legal for a sub (no-markup default); strictly negative is not.
                return { ok: false, status: 400, error: 'Invalid pricing configuration' }
            }

            subRecruiterId = resolved.recruiterId ?? null
            subRecruiterEarns = resolved.recruiterEarns
        } else {
            sellingPrice = parseFloat(shopPrice.selling_price)
            // Owner cost via the single shared resolver (lib/pricing/cost-basis) — expiry-aware,
            // so an owner whose dealer/agent window lapsed reverts to customer cost. (Spec D17.)
            costPrice = resolveOwnerCost(pkg, {
                role: shop.owner?.role,
                agent_expires_at: shop.owner?.agent_expires_at,
                dealer_expires_at: shop.owner?.dealer_expires_at,
            })
            profit = sellingPrice - costPrice
            if (sellingPrice <= 0 || profit <= 0) return { ok: false, status: 400, error: 'Invalid pricing configuration' }
        }

        const paystackFeePercent = resolveRoleFeeSetting(
            paystackFeeMap, ownerRole, 'shop_paystack_fee_percent', 1.95, shop.paystack_fee_percent
        )

        const ussdPercent = options.channel === 'ussd' ? await readUssdFeePercent(db) : 0
        const totals = shopDataTotal(sellingPrice, paystackFeePercent, ussdPercent)
        const paystackFee = totals.paystackFee
        totalAmount = totals.totalPesewas
        pkgNetwork = pkg.network; pkgSize = pkg.size
        metadataPayload = {
            order_type: 'data', package_id: packageId, network: pkg.network, package_size: pkg.size,
            selling_price: sellingPrice, cost_price: costPrice, profit, paystack_fee: paystackFee,
            // The percent that was charged, so a fee change between the prompt and the webhook
            // does not strand a paid order. The processor still recomputes from the DB price.
            ...(options.channel === 'ussd' ? { ussd_fee: totals.ussdFee, ussd_fee_percent: ussdPercent } : {}),
            // Sub-agent attribution (null for normal shops) — the processor re-verifies
            // ALL splits from the DB; these are display/trace hints, never trusted.
            recruiter_id: subRecruiterId, recruiter_earns: subRecruiterEarns,
        }
    }

    return {
        ok: true, shop, cleanPhone, validatedGuestEmail,
        totalAmountPesewas: totalAmount, metadataPayload, pkgNetwork, pkgSize, ownerRole,
    }
}

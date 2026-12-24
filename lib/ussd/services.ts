/**
 * What the menus need from the database and Paystack. Service role: every read of member data
 * is scoped by the number Uzo says is dialling.
 *
 * Direct sales use the normal role prices (customer, agent, dealer, sub-agent) of the account
 * holding the dialling number. A shop sale uses the storefront's own pricing.
 *
 * SECURITY: signup phone numbers are unverified, so a matching number does NOT prove who is
 * dialling. A MoMo sale takes that account's price (never above the public one, see
 * pickMomoPrice) but is never linked to the account. Only wallet payment, behind the member's
 * wallet payment (Capozy Wallet), which the owner chose to allow without a PIN, uses the account
 * itself. payWallet re-prices and the debit RPC checks the balance, so the screen is not trusted.
 */
import { sendOrderSms } from '@/lib/order-sms'
import { randomBytes } from 'crypto'
import { waitUntil } from '@vercel/functions'
import { limitDistributed } from '@/lib/distributed-rate-limit'
import { getAdminOOSNetworks, mergeOOS, isNetworkOOS } from '@/lib/network-stock'
import { resolveOwnerCost } from '@/lib/pricing/cost-basis'
import { effectiveRoleFromExpiry } from '@/lib/effective-role'
import { resolveSubAgentContext } from '@/lib/sub-agent-account'
import { resolveSubAgentDataCost } from '@/lib/sub-agent-data-pricing'
import { hasSubAgentPricingConfigured } from '@/lib/sub-agent-pricing'
import { recordPendingSubAgentEarning } from '@/lib/sub-agent-earnings'
import { isMashupCategory, shouldAutoFulfill } from '@/lib/mashup'
import { findBlacklistedPhones } from '@/lib/data-orders/guards'
import { phoneLookupVariants } from '@/lib/data-orders/phone'
import { placeDataOrders } from '@/lib/data-orders/place'
import { triggerFulfillment } from '@/lib/fulfillment-trigger'
import { computeShopCheckout, buildGuestEmail, sanitizeForPaystack, resolveShopDataFees, shopDataTotal, readUssdFeePercent } from '@/lib/shop-checkout'
import { resolveMomoWallet } from '@/lib/momo-wallet'
import { gatewayFor, getFlowGateway, startMomoCharge, submitMomoOtp, type GatewayId, type MomoNetwork } from '@/lib/payments/gateway'
import { confirmMoolrePayment, liveRecoveryDeps } from '@/lib/payments/moolre-recovery'
import { AIRTIME_NETWORK_KEY_MAP, quoteAirtime, resolveAirtimeLimits } from '@/lib/airtime-pricing'
import { placeAirtimeOrder } from '@/lib/data-orders/place-airtime'
import { sendAdminPushNotification } from '@/lib/push-service'
import {
    isRCEnabled, getMaxQuantity, getAvailableTypes, getAvailableCount, getTypeById,
    priceVoucherOrder, purchaseWithWallet,
} from '@/lib/results-checker-service'
import { deliverVouchers } from '@/lib/results-checker-notification-service'
import { computeShopRcCheckout, createPendingShopRcOrder, shopRcLimits } from '@/lib/shop-rc-checkout'
import { computeShopAfaCheckout } from '@/lib/shop-afa-checkout'
import { validateAfaRegistration } from '@/lib/afa-validation'
import { AFA_PRICE_KEYS, resolveAfaPrice } from '@/lib/afa-pricing'
import { resolveSubAgentAfaCost, AFA_PRODUCT_REF } from '@/lib/sub-agent-afa-pricing'
import { triggerAfaFulfillment } from '@/lib/afa-dispatch'
import { toFormData } from './afa-input'
import { TEXT, amountLabel } from './labels'
import { storefrontGateOn } from './gate'
import { rowsToMenuLabels, type MenuLabels } from './menu-labels'
import { isUssdPackage, pickMomoPrice, type RolePrice } from './pricing'
import type { Purchase, ShopRef, UssdServices } from './engine'

/** How long a charge waits for its code, and how many wrong codes are allowed. */
const OTP_WINDOW_MINUTES = 15
const OTP_MAX_ATTEMPTS = 3

const money = (n: number) => Math.round(n * 100) / 100
const newToken = () => randomBytes(8).toString('hex')

interface Member {
    id: string
    role: string | null
    status: string | null
    agent_expires_at: string | null
    dealer_expires_at: string | null
    email: string | null
    first_name: string | null
}

export function createUssdServices(db: any, sessionId: string, operator: string | null): UssdServices {
    let settingsCache: Record<string, unknown> | null = null
    const memberCache = new Map<string, Member | null>()
    const subCache = new Map<string, ReturnType<typeof resolveSubAgentContext>>()
    /** One lookup per request, however many packages are being priced. */
    const subContext = (userId: string) => {
        if (!subCache.has(userId)) subCache.set(userId, resolveSubAgentContext(db, userId))
        return subCache.get(userId)!
    }

    async function allSettings() {
        if (settingsCache) return settingsCache
        const { data, error } = await db
            .from('admin_settings')
            .select('key, value')
            .in('key', ['ussd_enabled', 'ussd_storefront_mode', 'ussd_fee_percent', 'ussd_share_network_names', 'ussd_hidden_products_normal', 'ussd_hidden_products_shop'])
        if (error) throw new Error(`USSD settings unavailable: ${error.message}`)
        settingsCache = Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]))
        return settingsCache!
    }

    let labelsCache: MenuLabels | null = null
    /** The admin's menu names. A failed read falls back to the defaults, so the menu still opens. */
    async function menuLabels(): Promise<MenuLabels> {
        if (labelsCache) return labelsCache
        const settings = await allSettings()
        const { data, error } = await db.from('ussd_menu_labels').select('scope, network, label')
        if (error) console.error('[USSD] menu names unavailable, using defaults:', error.message)
        labelsCache = rowsToMenuLabels(String(settings.ussd_share_network_names) !== 'false', error ? [] : data ?? [], {
            normal: settings.ussd_hidden_products_normal,
            shop: settings.ussd_hidden_products_shop,
        })
        return labelsCache
    }

    /**
     * The one account holding this number. Phone numbers are not unique at signup, so two
     * matches mean we cannot know who is dialling: treat them as a guest.
     */
    async function member(msisdn: string): Promise<Member | null> {
        if (memberCache.has(msisdn)) return memberCache.get(msisdn)!
        const { data, error } = await db
            .from('users')
            .select('id, role, status, agent_expires_at, dealer_expires_at, email, first_name')
            .in('phone_number', phoneLookupVariants(msisdn))
            .limit(2)
        if (error) throw new Error(`USSD member lookup failed: ${error.message}`)
        const found = data?.length === 1 && data[0].status !== 'suspended' ? (data[0] as Member) : null
        memberCache.set(msisdn, found)
        return found
    }

    // Asked once per request, so the price shown and the charge sent always agree.
    let gatewayCache: Promise<GatewayId> | null = null
    const gateway = () => (gatewayCache ??= getFlowGateway('ussd', db))
    /** Moolre takes its own fee from the payment, so USSD adds no payment fee of ours while it is on. */
    const noPaymentFees = async () => (await gateway()) === 'moolre'

    async function withFee(base: number) {
        if (await noPaymentFees()) return money(base)
        // The same percent the storefront processor and the shop quotes use: the admin's, or the shop Paystack fee.
        return money(base * (1 + (await readUssdFeePercent(db)) / 100))
    }

    /** What a Mobile Money sale from this number costs, or null when it cannot be sold. */
    async function momoQuote(msisdn: string, pkg: any) {
        const publicPrice = Number(pkg.price)
        if (!Number.isFinite(publicPrice) || publicPrice <= 0) return null
        const user = await member(msisdn)
        const price = pickMomoPrice(money(publicPrice), user ? await memberPrice(user, pkg) : null)
        return { ...price, total: await withFee(price.base) }
    }

    /** An account's own role price. */
    async function memberPrice(user: Member, pkg: any): Promise<RolePrice | null> {
        const pricingRole = effectiveRoleFromExpiry(user.role as any, user.agent_expires_at, user.dealer_expires_at)
        const role = ['admin', 'sub-admin', 'subagent'].includes(user.role ?? '') ? user.role! : pricingRole
        let base: number
        let recruiter: RolePrice['recruiter'] = null

        const sub = await subContext(user.id)
        if (sub.isSub) {
            if (!sub.effectiveActive || !sub.recruiterId) return null
            if (!isMashupCategory(pkg.category) && !(await hasSubAgentPricingConfigured(db, sub.recruiterId, user.id, 'data', pkg.id))) return null
            const resolved = await resolveSubAgentDataCost(db, user.id, pkg.id, pkg, pkg.category)
            if (!resolved.ok) return null
            base = resolved.subCost
            if (resolved.recruiterEarns > 0 && resolved.recruiterId) {
                recruiter = { recruiterId: resolved.recruiterId, subUserId: user.id, amount: resolved.recruiterEarns }
            }
        } else {
            base = resolveOwnerCost(pkg, {
                role: user.role,
                agent_expires_at: user.agent_expires_at,
                dealer_expires_at: user.dealer_expires_at,
            } as any)
        }

        if (!Number.isFinite(base) || base <= 0) return null
        return { base: money(base), role, recruiter }
    }

    async function loadPackage(packageId: string) {
        const { data } = await db
            .from('data_packages')
            .select('*')
            .eq('id', packageId)
            .eq('is_available', true)
            .maybeSingle()
        // A mashup package id from a stale screen can never be priced or sold here.
        return isUssdPackage(data) ? (data as any) : null
    }

    /**
     * A shop code an admin has switched off must stop selling at once, including in a session that
     * was already open or one resumed later, so this is checked when pricing and when charging.
     */
    async function shopIsOpen(shopId: string): Promise<boolean> {
        // The same conditions findShop needs to let a code in.
        const { data } = await db.from('shop_profiles').select('ussd_active, is_active, approval_status').eq('id', shopId).maybeSingle()
        return data?.ussd_active === true && data?.is_active === true && data?.approval_status === 'approved'
    }

    // ── Airtime ──────────────────────────────────────────────────────────────
    /** Airtime settings for one network, or null for a network airtime does not have. */
    async function airtimeSettings(network: string): Promise<Record<string, string> | null> {
        const key = AIRTIME_NETWORK_KEY_MAP[network]
        if (!key) return null
        const roles = ['customer', 'agent', 'dealer']
        const { data, error } = await db
            .from('admin_settings')
            .select('key, value')
            .in('key', [
                `airtime_enabled_${key}`, 'dashboard_airtime_enabled', 'storefront_airtime_enabled',
                ...roles.flatMap(r => [`airtime_fee_${key}_${r}`, `airtime_min_amount_${r}`, `airtime_max_amount_${r}`]),
            ])
        if (error) throw new Error(`USSD airtime settings unavailable: ${error.message}`)
        // admin_settings.value is jsonb: always compare as text.
        return Object.fromEntries((data ?? []).map((r: any) => [r.key, String(r.value)]))
    }

    /** Airtime is on for this network, on the storefront (shop) or the member side (direct). */
    const airtimeOn = (settings: Record<string, string>, network: string, shop?: ShopRef) =>
        settings[`airtime_enabled_${AIRTIME_NETWORK_KEY_MAP[network]}`] !== 'false' &&
        (shop ? settings.storefront_airtime_enabled !== 'false' : settings.dashboard_airtime_enabled !== 'false')

    /** The role an airtime price is read for: only agent and dealer have their own, expiry applied. */
    const airtimeRole = (user: Member | null) => {
        const r = user ? effectiveRoleFromExpiry(user.role as any, user.agent_expires_at, user.dealer_expires_at) : 'customer'
        return r === 'agent' || r === 'dealer' ? r : 'customer'
    }

    /** A member's airtime price: the recipient gets exactly `amount`, the member pays the fee on top. */
    async function memberAirtimeQuote(user: Member | null, network: string, amount: number) {
        const settings = await airtimeSettings(network)
        if (!settings || !airtimeOn(settings, network)) return null
        const role = airtimeRole(user)
        const result = quoteAirtime({ settings, network, role, amount, useExactAmount: true })
        return result.ok ? { ...result.quote, role } : null
    }

    const shopAirtimeCheckout = async (shop: ShopRef, network: string, amount: number, recipient: string) =>
        computeShopCheckout(db, { shopSlug: shop.slug, orderType: 'airtime', network, amount: String(amount), useExactAmount: true, guestPhone: recipient } as any, { channel: 'ussd', noPaymentFees: await noPaymentFees() })

    const shopCheckout = async (shop: ShopRef, packageId: string, recipient: string) =>
        // channel 'ussd' adds the admin's USSD fee, so the quote and the charge match the list.
        computeShopCheckout(db, { shopSlug: shop.slug, packageId, guestPhone: recipient, orderType: 'data' } as any, { channel: 'ussd', noPaymentFees: await noPaymentFees() })

    // ── Results checker ──────────────────────────────────────────────────────
    /** Voucher names are the admin's own; they are cut so a long one cannot fill the screen. */
    const VOUCHER_NAME_MAX = 20
    const voucherLabel = (quantity: number, name: string) => `${quantity} x ${name.slice(0, VOUCHER_NAME_MAX)}`

    /** A member's price for this order, stock included, or null when it cannot be sold to them. */
    async function memberVoucherPrice(user: Member, typeId: string, quantity: number) {
        if (!(await isRCEnabled())) return null
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > (await getMaxQuantity())) return null
        const type = await getTypeById(typeId)
        if (!type || !type.is_active) return null
        // The wallet sale takes vouchers from stock in one transaction; no stock, no sale.
        if ((await getAvailableCount(typeId)) < quantity) return null
        const role = effectiveRoleFromExpiry(user.role as any, user.agent_expires_at, user.dealer_expires_at)
        try {
            const { breakdown } = await priceVoucherOrder(db, { userId: user.id, userRole: role, type, quantity })
            return breakdown.total > 0 ? { type, role, total: money(breakdown.total) } : null
        } catch {
            // Sub-agent pricing not set up, or a price below cost: not for sale.
            return null
        }
    }

    // ── AFA registration ─────────────────────────────────────────────────────
    /** A member's registration price (sub-agent pricing included), or null when it cannot be sold to them. */
    async function memberAfaPrice(user: Member) {
        const { data, error } = await db.from('admin_settings').select('key, value').in('key', [...AFA_PRICE_KEYS])
        if (error) return null
        const settings: Record<string, string> = Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]))
        const role = effectiveRoleFromExpiry(user.role as any, user.agent_expires_at, user.dealer_expires_at)
        let price = resolveAfaPrice(settings, role)
        if (price === null) return null
        let recruiter: { recruiterId: string; amount: number } | null = null

        const sub = await subContext(user.id)
        if (sub.isSub) {
            // Not set up for this sub-agent: not for sale.
            if (!sub.effectiveActive || !sub.recruiterId) return null
            if (!(await hasSubAgentPricingConfigured(db, sub.recruiterId, user.id, 'afa', AFA_PRODUCT_REF))) return null
            const cost = await resolveSubAgentAfaCost(db, user.id, settings)
            if (!cost.isSub || !cost.ok) return null
            price = cost.subCost
            if (cost.recruiterEarns > 0 && cost.recruiterId) recruiter = { recruiterId: cost.recruiterId, amount: cost.recruiterEarns }
        }
        return Number.isFinite(price) && price > 0 ? { price: money(price), recruiter } : null
    }

    /** The package of a direct sale, if it can still be sold. */
    async function sellable(packageId: string) {
        const pkg = await loadPackage(packageId)
        return pkg && !isNetworkOOS(await getAdminOOSNetworks(db), pkg.network) ? pkg : null
    }

    /** An open voucher or registration whose charge never started is deleted, as the website does: it was never paid. */
    async function dropOpenOrder(reference: string) {
        if (reference.startsWith('RC-')) {
            await db.from('results_checker_orders').delete().eq('reference_code', reference).eq('payment_status', 'pending_payment')
        } else if (reference.startsWith('SHOPAFA-')) {
            await db.from('shop_afa_pending_orders').delete().eq('paystack_reference', reference).eq('status', 'awaiting_payment')
        }
    }

    /**
     * Sends the MoMo prompt AFTER the USSD reply, because a handset cannot show a prompt while
     * a USSD screen is still open.
     */
    function chargeAfterSession(reference: string, msisdn: string, provider: string, pesewas: number, email: string, metadata: Record<string, unknown>) {
        waitUntil((async () => {
            await new Promise(resolve => setTimeout(resolve, 4000))
            try {
                // The active gateway (Paystack or Moolre) takes the charge and records which one it was.
                const { result, gateway: chargedOn } = await startMomoCharge({
                    reference, amountGhs: pesewas / 100, email, phone: msisdn, network: provider as MomoNetwork, metadata,
                }, { flow: 'ussd', gateway: await gateway() })
                // Do not wait for Moolre's callback: ask it what happened while the payer approves.
                const confirm = () => chargedOn === 'moolre' ? confirmMoolrePayment(reference, liveRecoveryDeps) : null
                // A timeout or network error: the prompt may already be out. Leave the open order so a late payment can settle it.
                if (result.kind === 'unknown') {
                    console.error(`[USSD] charge ${reference} outcome unknown; the open order stays`)
                    await confirm()
                    return
                }
                const status = result.status
                if (result.kind === 'otp') {
                    // A first-time payer gets a code by SMS. The session is closed, so the
                    // charge waits here, with its order still open, until they dial again and type it.
                    const { error } = await db.from('ussd_otp_charges').insert({
                        reference, mobile: msisdn, expires_at: new Date(Date.now() + OTP_WINDOW_MINUTES * 60_000).toISOString(),
                    })
                    if (error) {
                        console.error(`[USSD] charge ${reference} needs a code but it could not be saved: ${error.message}`)
                        await dropOpenOrder(reference)
                    }
                    // Housekeeping: rows are useless a day after they expire.
                    await db.from('ussd_otp_charges').delete().lt('expires_at', new Date(Date.now() - 24 * 3600_000).toISOString())
                } else if (result.kind === 'failed' || !['pay_offline', 'pending', 'success'].includes(status)) {
                    // send_pin and friends cannot be answered once the session is closed,
                    // and nobody can be told on screen. Log it plainly and close the pending row so
                    // it does not sit open for two hours.
                    console.error(`[USSD] charge ${reference} could not start (${status || 'unknown'}); the caller was not prompted`)
                    if (reference.startsWith('USSD-')) {
                        await db.from('ussd_pending_orders').update({ status: 'expired' }).eq('payment_reference', reference).eq('status', 'pending')
                    }
                    await dropOpenOrder(reference)
                } else {
                    await confirm()
                }
            } catch (e) {
                console.error(`[USSD] charge ${reference} failed:`, e)
                // The charge may already have started: the open order stays so a late payment can still settle it.
            }
        })())
    }

    return {
        async settings() {
            const s = await allSettings()
            return { enabled: String(s.ussd_enabled) === 'true', shopCodeRequired: storefrontGateOn(s.ussd_storefront_mode), labels: await menuLabels() }
        },

        async isMember(msisdn) {
            return (await member(msisdn)) !== null
        },

        async findShop(code, msisdn) {
            const clean = code.trim().toUpperCase()
            if (!/^[A-Z0-9]{3,10}$/.test(clean)) return null
            // Codes are short, so guessing them is limited per session AND per number: a new
            // session costs nothing, so the session limit alone would not stop a guesser.
            if (!(await limitDistributed('ussd-shop-code', sessionId, 5, 300)).allowed) return null
            if (!(await limitDistributed('ussd-shop-code-msisdn', msisdn, 15, 1800)).allowed) return null
            const { data } = await db
                .from('shop_profiles')
                .select('id, shop_slug, shop_name')
                .eq('ussd_code', clean)
                .eq('ussd_active', true)
                .eq('is_active', true)
                .eq('approval_status', 'approved')
                .maybeSingle()
            return data ? { id: data.id, slug: data.shop_slug, name: String(data.shop_name) } : null
        },

        async shopOpen(shop) {
            const { data } = await db
                .from('shop_profiles')
                .select('id')
                .eq('id', shop.id)
                .eq('ussd_active', true)
                .eq('is_active', true)
                .eq('approval_status', 'approved')
                .maybeSingle()
            return !!data
        },

        async listBundles(msisdn, network, shop) {
            let oos = await getAdminOOSNetworks(db)
            if (shop) {
                // A shop switched off since the caller got in has nothing to show.
                if (!(await shopIsOpen(shop.id))) return []
                const { data } = await db.from('shop_profiles').select('oos_networks').eq('id', shop.id).maybeSingle()
                oos = mergeOOS(oos, data?.oos_networks)
            }
            if (isNetworkOOS(oos, network)) return []

            let { data: packages } = await db
                .from('data_packages')
                .select('*')
                .eq('network', network)
                .eq('is_available', true)
                .order('sort_order', { ascending: true })
            // Mashup (and anything else that is not a plain package) never goes on this menu.
            packages = (packages ?? []).filter(isUssdPackage)
            if (!packages.length) return []

            if (shop) {
                const { data: rows } = await db
                    .from('shop_pricing')
                    .select('package_id, selling_price')
                    .eq('shop_id', shop.id)
                    .in('package_id', packages.map((p: any) => p.id))
                const prices = new Map<string, number>((rows ?? []).map((r: any) => [r.package_id, Number(r.selling_price)]))
                // Show what the caller will actually pay (price + Paystack fee + USSD fee), the same
                // figure the confirm screen and the charge use.
                const fees = await resolveShopDataFees(db, shop.id, true, await noPaymentFees())
                return packages
                    .filter((p: any) => (prices.get(p.id) ?? 0) > 0)
                    .map((p: any) => ({
                        id: p.id,
                        size: String(p.size),
                        price: money(shopDataTotal(prices.get(p.id)!, fees.paystackPercent, fees.ussdPercent).totalPesewas / 100),
                    }))
            }

            const priced = await Promise.all(packages.map(async (p: any) => {
                const quote = await momoQuote(msisdn, p)
                return quote ? { id: p.id as string, size: String(p.size), price: quote.total } : null
            }))
            return priced.filter(Boolean) as Array<{ id: string; size: string; price: number }>
        },

        async quote(msisdn, packageId, recipient, shop) {
            if (shop) {
                if (!(await shopIsOpen(shop.id))) return null
                const pkg = await loadPackage(packageId)
                if (!pkg) return null
                const checkout = await shopCheckout(shop, packageId, recipient)
                return checkout.ok ? { size: String(pkg.size), total: money(checkout.totalAmountPesewas / 100) } : null
            }
            const pkg = await sellable(packageId)
            const quote = pkg && (await momoQuote(msisdn, pkg))
            return quote ? { size: String(pkg.size), total: quote.total } : null
        },

        async airtimeLimits(msisdn, network, shop) {
            const settings = await airtimeSettings(network)
            if (!settings || !airtimeOn(settings, network, shop)) return null
            if (shop && !(await shopIsOpen(shop.id))) return null
            return resolveAirtimeLimits(settings, shop ? 'customer' : airtimeRole(await member(msisdn)))
        },

        async quoteAirtime(msisdn, network, amount, recipient, shop) {
            if (shop) {
                if (!(await shopIsOpen(shop.id))) return null
                // The shop's own airtime fee and the admin's, exactly as on the storefront.
                const checkout = await shopAirtimeCheckout(shop, network, amount, recipient)
                return checkout.ok ? { size: amountLabel(amount), total: money(checkout.totalAmountPesewas / 100) } : null
            }
            // No account, no wallet: a direct airtime sale has nothing to price.
            const user = await member(msisdn)
            const quote = user && (await memberAirtimeQuote(user, network, amount))
            return quote ? { size: amountLabel(amount), total: quote.totalPaid } : null
        },

        async airtimeWallet(msisdn, network, amount) {
            const user = await member(msisdn)
            if (!user) return null
            const quote = await memberAirtimeQuote(user, network, amount)
            if (!quote) return null
            const { data: wallet } = await db.from('wallets').select('balance').eq('user_id', user.id).maybeSingle()
            return wallet ? { balance: Number(wallet.balance), total: quote.totalPaid } : null
        },

        async voucherTypes(msisdn, shop) {
            if (shop) {
                if (!(await shopIsOpen(shop.id)) || !(await shopRcLimits())) return []
            } else if (!(await isRCEnabled()) || !(await member(msisdn))) {
                return []
            }
            // Only types in stock: a caller cannot be told when a backordered voucher arrives.
            const types = await getAvailableTypes()
            return types
                .filter(t => (t.available_count ?? 0) > 0)
                .map(t => ({ id: t.id, name: t.name.slice(0, VOUCHER_NAME_MAX) }))
        },

        async voucherMax(shop) {
            if (shop) return (await shopRcLimits())?.maxQuantity ?? null
            return (await isRCEnabled()) ? getMaxQuantity() : null
        },

        async quoteVoucher(msisdn, typeId, quantity, recipient, shop) {
            if (shop) {
                if (!(await shopIsOpen(shop.id))) return null
                const checkout = await computeShopRcCheckout(db, { shopId: shop.id, typeId, quantity, recipient, noPaymentFees: await noPaymentFees() })
                return checkout.ok ? { size: voucherLabel(quantity, checkout.type.name), total: money(checkout.totalPesewas / 100) } : null
            }
            // No account, no wallet: a direct voucher sale has nothing to price.
            const user = await member(msisdn)
            const price = user && (await memberVoucherPrice(user, typeId, quantity))
            return price ? { size: voucherLabel(quantity, price.type.name), total: price.total } : null
        },

        async voucherWallet(msisdn, typeId, quantity) {
            const user = await member(msisdn)
            const price = user && (await memberVoucherPrice(user, typeId, quantity))
            if (!user || !price) return null
            const { data: wallet } = await db.from('wallets').select('balance').eq('user_id', user.id).maybeSingle()
            return wallet ? { balance: Number(wallet.balance), total: price.total } : null
        },

        async afaAvailable(msisdn, shop) {
            if (shop) {
                if (!(await shopIsOpen(shop.id))) return false
                const { data: on } = await db.from('admin_settings').select('value').eq('key', 'storefront_afa_enabled').maybeSingle()
                if (String(on?.value) !== 'true') return false
                const { data } = await db.from('shop_profiles').select('afa_selling_price').eq('id', shop.id).maybeSingle()
                return parseFloat(String(data?.afa_selling_price ?? 0)) > 0
            }
            const user = await member(msisdn)
            return !!user && (await memberAfaPrice(user)) !== null
        },

        async quoteAfa(msisdn, form, phone, shop) {
            if (shop) {
                if (!(await shopIsOpen(shop.id))) return null
                // The website's own checks: the same validator, prices and shop rules.
                const checkout = await computeShopAfaCheckout(db, { shopSlug: shop.slug, guestPhone: phone, formData: toFormData(form, phone) }, { channel: 'ussd', noPaymentFees: await noPaymentFees() })
                return checkout.ok ? { size: 'AFA registration', total: money(checkout.totalAmountPesewas / 100) } : null
            }
            const user = await member(msisdn)
            const price = user && (await memberAfaPrice(user))
            if (!price || !validateAfaRegistration(toFormData(form, phone)).ok) return null
            return { size: 'AFA registration', total: price.price }
        },

        async afaWallet(msisdn) {
            const user = await member(msisdn)
            const price = user && (await memberAfaPrice(user))
            if (!user || !price) return null
            const { data: wallet } = await db.from('wallets').select('balance').eq('user_id', user.id).maybeSingle()
            return wallet ? { balance: Number(wallet.balance), total: price.price } : null
        },

        async isBlacklisted(phone) {
            return (await findBlacklistedPhones(db, [phone])).size > 0
        },

        async wallet(msisdn, packageId) {
            const user = await member(msisdn)
            if (!user) return null
            const pkg = await sellable(packageId)
            const price = pkg && (await memberPrice(user, pkg))
            if (!price) return null
            const { data: wallet } = await db.from('wallets').select('balance').eq('user_id', user.id).maybeSingle()
            if (!wallet) return null
            return { balance: Number(wallet.balance), total: await withFee(price.base) }
        },

        async hasPendingOtp(msisdn) {
            const { data, error } = await db
                .from('ussd_otp_charges')
                .select('reference')
                .eq('mobile', msisdn)
                .eq('used', false)
                .lt('attempts', OTP_MAX_ATTEMPTS)
                .gt('expires_at', new Date().toISOString())
                .limit(1)
            // A failed read hides the option rather than failing the whole menu.
            if (error) { console.error('[USSD] could not look up a waiting code:', error.message); return false }
            return (data?.length ?? 0) > 0
        },

        async submitOtp(msisdn, otp) {
            if (!(await limitDistributed('ussd-otp', msisdn, 8, 900)).allowed) return 'locked'
            // The newest open charge for this number only.
            const { data: open } = await db
                .from('ussd_otp_charges')
                .select('reference')
                .eq('mobile', msisdn)
                .eq('used', false)
                .lt('attempts', OTP_MAX_ATTEMPTS)
                .gt('expires_at', new Date().toISOString())
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle()
            if (!open) return 'expired'
            // Spend an attempt BEFORE asking Paystack, in one statement, so parallel guesses
            // cannot get more than OTP_MAX_ATTEMPTS tries between them.
            const { data: taken, error: takeError } = await db.rpc('take_ussd_otp_attempt', { p_reference: open.reference, p_mobile: msisdn, p_max: OTP_MAX_ATTEMPTS })
            if (takeError) throw new Error(`USSD code attempt failed: ${takeError.message}`)
            if (!taken) return 'locked'

            // Never log the code or the gateway's reply: only whether it worked.
            // If the gateway cannot be reached the payer did nothing wrong: give the attempt back.
            const giveBack = () => db.rpc('refund_ussd_otp_attempt', { p_reference: open.reference, p_mobile: msisdn })
            // Goes to the gateway this charge started on (Paystack or Moolre).
            let out
            try {
                out = await submitMomoOtp(open.reference, otp)
            } catch {
                await giveBack()
                throw new Error('Payment code check could not be reached')
            }
            if (out.outcome === 'unavailable') {
                await giveBack()
                throw new Error('Payment code check unavailable')
            }
            if (out.outcome === 'accepted' && ['success', 'pay_offline', 'pending'].includes(out.status)) {
                await db.from('ussd_otp_charges').update({ used: true }).eq('reference', open.reference)
                // The prompt is out now. A Paystack charge answers by webhook; a Moolre one we also ask about.
                waitUntil(gatewayFor(open.reference, db)
                    .then(on => on === 'moolre' ? confirmMoolrePayment(open.reference, liveRecoveryDeps) : null)
                    .catch(e => console.error(`[USSD] charge ${open.reference} could not be confirmed:`, e)))
                return 'ok'
            }
            return Number(taken) >= OTP_MAX_ATTEMPTS ? 'locked' : 'wrong'
        },

        async claimSubmit() {
            const { data, error } = await db
                .from('ussd_sessions')
                .update({ completed: true, service_used: 'data', updated_at: new Date().toISOString() })
                .eq('session_id', sessionId)
                .eq('completed', false)
                .select('id')
            if (error) throw new Error(`USSD submit claim failed: ${error.message}`)
            return (data?.length ?? 0) === 1
        },

        async payMomo(msisdn, purchase) {
            // The payer is always the number that dialled; limit prompts to it across all charge routes.
            if (!(await limitDistributed('momo-payer', msisdn, 4, 120)).allowed) return { ok: false, message: TEXT.error }
            const wallet = resolveMomoWallet(msisdn, undefined, false)
            if (!wallet.ok) return { ok: false, message: TEXT.error }

            if (purchase.shop) {
                if (!(await shopIsOpen(purchase.shop.id))) return { ok: false, message: TEXT.unavailable }
                if (purchase.product === 'results') {
                    // Re-priced here, and the open order is written before the charge so the
                    // webhook can settle it. The shop owner's profit is credited by that webhook, after payment.
                    const rc = await computeShopRcCheckout(db, {
                        shopId: purchase.shop.id, typeId: purchase.typeId ?? '', quantity: purchase.quantity ?? 0, recipient: purchase.recipient,
                        noPaymentFees: await noPaymentFees(),
                    })
                    if (!rc.ok || money(rc.totalPesewas / 100) !== purchase.total) return { ok: false, message: TEXT.unavailable }
                    const order = await createPendingShopRcOrder(db, rc)
                    if (!order) return { ok: false, message: TEXT.error }
                    chargeAfterSession(order.reference, msisdn, wallet.provider, rc.totalPesewas, buildGuestEmail(msisdn), order.metadata)
                    return { ok: true }
                }
                if (purchase.product === 'afa') {
                    if (!purchase.afa) return { ok: false, message: TEXT.unavailable }
                    const afa = await computeShopAfaCheckout(db, {
                        shopSlug: purchase.shop.slug, guestPhone: purchase.recipient, formData: toFormData(purchase.afa, purchase.recipient),
                    }, { channel: 'ussd', noPaymentFees: await noPaymentFees() })
                    if (!afa.ok || money(afa.totalAmountPesewas / 100) !== purchase.total) return { ok: false, message: TEXT.unavailable }
                    // SHOPAFA- is settled by the webhook (processShopAfaOrder), which credits the shop profit after payment.
                    const reference = `SHOPAFA-${afa.shop.id.slice(0, 8)}-${Date.now()}-${randomBytes(4).toString('hex')}`
                    // The registration is saved BEFORE the charge, so a payment never exists without it.
                    // It never goes to Paystack, and the error is logged without its details (they can hold the row).
                    const { error } = await db.from('shop_afa_pending_orders').insert({
                        paystack_reference: reference, shop_id: afa.shop.id, guest_phone: afa.cleanPhone, guest_email: null,
                        order_payload: afa.metadataPayload.form_data, cost_price: afa.costPrice, selling_price: afa.sellingPrice,
                        profit: afa.profit, paystack_fee: afa.metadataPayload.paystack_fee, ussd_fee: afa.ussdFee, status: 'awaiting_payment',
                    })
                    if (error) {
                        console.error('[USSD] could not save the registration:', { code: error.code, message: error.message })
                        return { ok: false, message: TEXT.error }
                    }
                    const safeShopName = sanitizeForPaystack(afa.shop.shop_name)
                    chargeAfterSession(reference, msisdn, wallet.provider, afa.totalAmountPesewas, buildGuestEmail(msisdn), {
                        shop_id: afa.shop.id, shop_name: safeShopName, shop_slug: afa.shop.shop_slug,
                        guest_phone: afa.cleanPhone, guest_email: null, order_type: 'afa', channel: 'ussd',
                    })
                    return { ok: true }
                }
                const checkout = purchase.product === 'airtime'
                    ? await shopAirtimeCheckout(purchase.shop, purchase.network, purchase.amount!, purchase.recipient)
                    : await shopCheckout(purchase.shop, purchase.packageId, purchase.recipient)
                if (!checkout.ok || money(checkout.totalAmountPesewas / 100) !== purchase.total) return { ok: false, message: TEXT.unavailable }
                const { shop } = checkout
                // SHOP- references are settled by the existing webhook and processShopOrder.
                chargeAfterSession(
                    `SHOP-${shop.id.slice(0, 8)}-USSD-${newToken()}`,
                    msisdn, wallet.provider, checkout.totalAmountPesewas, buildGuestEmail(msisdn),
                    {
                        shop_id: shop.id, shop_name: sanitizeForPaystack(shop.shop_name), shop_slug: shop.shop_slug, slug: shop.shop_slug,
                        guest_phone: checkout.cleanPhone, fulfillment_mode: shop.fulfillment_mode, channel: 'ussd',
                        ...checkout.metadataPayload,
                    },
                )
                return { ok: true }
            }

            // Direct airtime and vouchers are paid from a wallet, never by an unlinked Mobile Money charge.
            if (purchase.product !== 'data') return { ok: false, message: TEXT.unavailable }
            // The number picks the price only. The sale is not linked to its account: see the top.
            const pkg = await sellable(purchase.packageId)
            const quote = pkg && (await momoQuote(msisdn, pkg))
            if (!quote || quote.total !== purchase.total) return { ok: false, message: TEXT.unavailable }
            const reference = `USSD-${newToken()}`
            const { error } = await db.from('ussd_pending_orders').insert({
                session_id: reference,
                payment_reference: reference,
                mobile: msisdn,
                service_type: 'data',
                operator,
                user_id: null,
                price: purchase.total,
                order_payload: {
                    packageId: pkg.id, network: pkg.network, size: pkg.size, recipient: purchase.recipient,
                    costPrice: Number(pkg.cost_price) || 0, category: pkg.category || 'data', sessionId,
                    role: quote.role, recruiter: quote.recruiter,
                },
            })
            if (error) {
                console.error('[USSD] could not save pending order:', error.message)
                return { ok: false, message: TEXT.error }
            }
            chargeAfterSession(reference, msisdn, wallet.provider, Math.round(purchase.total * 100), buildGuestEmail(msisdn), { channel: 'ussd' })
            return { ok: true }
        },

        async payWallet(msisdn, purchase) {
            const user = await member(msisdn)

            if (purchase.product === 'afa') {
                // Re-priced and re-validated here: the screen is never trusted. Same RPC as the website.
                const price = user && (await memberAfaPrice(user))
                if (!user || !price || !purchase.afa || price.price !== purchase.total) return { ok: false, message: TEXT.unavailable }
                const formData = toFormData(purchase.afa, purchase.recipient)
                if (!validateAfaRegistration(formData).ok) return { ok: false, message: TEXT.unavailable }
                const reference = `USSD-AFA-${newToken()}`
                const { data: result, error } = await db.rpc('process_afa_order', {
                    p_user_id: user.id, p_amount: price.price, p_form_data: formData, p_reference_code: reference,
                })
                if (error) {
                    const text = `${error.message ?? ''}`
                    if (text.includes('INSUFFICIENT_BALANCE')) return { ok: false, message: TEXT.lowBalance }
                    if (error.code === '23505' || text.includes('duplicate key')) return { ok: false, message: TEXT.alreadyDone }
                    // Code and message only: the error's details can hold the row, with the applicant's card number.
                    console.error('[USSD] registration order failed:', { code: error.code, message: text.slice(0, 120) })
                    return { ok: false, message: TEXT.error }
                }
                if (result?.order_id) {
                    await db.from('afa_orders').update({ source: 'ussd' }).eq('id', result.order_id)
                    waitUntil(triggerAfaFulfillment(db, result.order_id, {
                        fullName: purchase.afa.fullName, phone: purchase.recipient, region: purchase.afa.region,
                        occupation: 'N/A', idNumber: purchase.afa.idNumber,
                    }).catch((e: any) => console.error('[USSD] registration dispatch failed:', e?.message)))
                }
                if (price.recruiter) {
                    await recordPendingSubAgentEarning(db, {
                        orderReference: reference, orderTable: 'afa_orders', recruiterId: price.recruiter.recruiterId,
                        subUserId: user.id, amount: price.recruiter.amount,
                    }).catch(e => console.error('[USSD] recordPendingSubAgentEarning threw:', e))
                }
                waitUntil(sendAdminPushNotification({
                    title: 'New USSD AFA registration', body: `${reference}: a registration was paid from a wallet.`, url: '/admin/afa-management',
                }).catch(e => console.error('[USSD] registration alert failed:', e)))
                return { ok: true }
            }

            if (purchase.product === 'results') {
                // Re-priced here: the screen is never trusted. One database transaction debits the
                // wallet and assigns the vouchers; they are sent by SMS (and email), never shown on screen.
                const price = user && (await memberVoucherPrice(user, purchase.typeId ?? '', purchase.quantity ?? 0))
                if (!user || !price || price.total !== purchase.total) return { ok: false, message: TEXT.unavailable }
                try {
                    const customerName = user.first_name || null
                    const result = await purchaseWithWallet({
                        userId: user.id, userRole: price.role, typeId: price.type.id, quantity: purchase.quantity!,
                        customerPhone: purchase.recipient, customerEmail: user.email, customerName,
                        referenceCode: `RC-USSD-${newToken()}`, source: 'ussd', dedupeSeconds: 30, expectedTotal: purchase.total,
                    })
                    if (result.duplicate) return { ok: false, message: TEXT.alreadyDone }
                    waitUntil(deliverVouchers(
                        { ...result.order, customer_phone: purchase.recipient, customer_email: user.email, customer_name: customerName } as any,
                        result.vouchers,
                    ).catch(e => console.error('[USSD] voucher delivery failed:', e)))
                    return { ok: true }
                } catch (e: any) {
                    switch (e?.message) {
                        case 'INSUFFICIENT_BALANCE': return { ok: false, message: TEXT.lowBalance }
                        case 'INSUFFICIENT_INVENTORY': return { ok: false, message: TEXT.soldOut }
                        case 'RECENT_DUPLICATE':
                        case 'REFERENCE_IN_USE': return { ok: false, message: TEXT.alreadyDone }
                        case 'PRICE_CHANGED':
                        case 'VOUCHER_TYPE_NOT_FOUND':
                        case 'SUB_AGENT_PRICING_UNAVAILABLE': return { ok: false, message: TEXT.unavailable }
                    }
                    console.error('[USSD] voucher wallet purchase failed:', e?.message)
                    return { ok: false, message: TEXT.error }
                }
            }

            if (purchase.product === 'airtime') {
                // Re-priced here: the screen is never trusted. Delivery is manual, from /admin/airtime.
                const quote = user && purchase.amount ? await memberAirtimeQuote(user, purchase.network, purchase.amount) : null
                if (!user || !quote || quote.totalPaid !== purchase.total) return { ok: false, message: TEXT.unavailable }
                const reference = `USSD-A-${newToken()}`
                const placed = await placeAirtimeOrder(db, user.id, {
                    reference_code: reference,
                    beneficiary_phone: purchase.recipient,
                    network: purchase.network as 'MTN' | 'Telecel' | 'AT',
                    type: 'airtime',
                    bundle_preference: null,
                    airtime_amount: quote.airtimeAmount,
                    fee_rate: quote.feeRate,
                    fee_amount: quote.feeAmount,
                    total_paid: quote.totalPaid,
                    use_exact_amount: true,
                    user_role: quote.role,
                    source: 'ussd',
                })
                if (!placed.ok) {
                    if (placed.code === 'INSUFFICIENT_BALANCE') return { ok: false, message: TEXT.lowBalance }
                    if (placed.code === 'RECENT_DUPLICATE' || placed.code === 'REFERENCE_IN_USE') return { ok: false, message: TEXT.alreadyDone }
                    return { ok: false, message: TEXT.error }
                }
                if (placed.duplicate) return { ok: false, message: TEXT.alreadyDone }
                waitUntil(sendAdminPushNotification({
                    title: 'New USSD airtime order',
                    body: `${reference}: GHS ${quote.airtimeAmount.toFixed(2)} ${purchase.network} airtime to deliver.`,
                    url: '/admin/airtime',
                }).catch(e => console.error('[USSD] airtime alert failed:', e)))
                return { ok: true }
            }

            const pkg = user && (await sellable(purchase.packageId))
            const price = pkg && (await memberPrice(user!, pkg))
            if (!user || !price || (await withFee(price.base)) !== purchase.total) return { ok: false, message: TEXT.unavailable }

            const reference = `USSD-W-${newToken()}`
            const placed = await placeDataOrders(db, user.id, [{
                reference_code: reference,
                phone_number: purchase.recipient,
                network: pkg.network,
                size: pkg.size,
                price: purchase.total,
                cost_price: Number(pkg.cost_price) || 0,
                role_at_time: price.role,
                status: 'pending',
                fulfillment_method: shouldAutoFulfill(pkg.category) ? 'auto' : 'manual',
                category: pkg.category || 'data',
                source: 'ussd',
            }])
            if (!placed.ok) return { ok: false, message: placed.code === 'INSUFFICIENT_BALANCE' ? TEXT.lowBalance : TEXT.error }
            if (placed.duplicate) return { ok: false, message: TEXT.alreadyDone }

            const order = placed.orders[0]
            waitUntil(sendOrderSms({ channel: 'web', product: 'data', recipient: purchase.recipient, reference, size: pkg.size, network: pkg.network }))
            waitUntil((async () => {
                if (price.recruiter) {
                    await recordPendingSubAgentEarning(db, {
                        orderReference: reference, orderTable: 'orders',
                        ...price.recruiter,
                    }).catch(e => console.error('[USSD] recordPendingSubAgentEarning threw:', e))
                }
                if (shouldAutoFulfill(pkg.category)) {
                    await triggerFulfillment(order.id, pkg.network, { email: user.email || 'Unknown', name: user.first_name || 'Customer' })
                }
            })())
            return { ok: true }
        },
    }
}

/**
 * The one place order-confirmation SMS are sent from. Server only.
 *
 * Every order path calls sendOrderSms; whether anything goes out is decided here:
 * API orders never, otherwise the admin's switches (Admin > Settings > SMS). Never throws.
 */
import { createServerClient } from '@/lib/supabase'
import { sendSMS } from '@/lib/sms-service'
import { validateShopName } from '@/lib/shop-profile-rules'
import {
    SMS_SETTINGS_KEY, SMS_TEMPLATE_MAX, parseSmsSettings, renderSmsTemplate, isApiOrder,
    type SmsChannel, type SmsOrderKey, type SmsProduct,
} from '@/lib/sms-settings'

export interface OrderSmsInput {
    channel: SmsChannel
    product: SmsProduct
    recipient: string | null | undefined
    reference: string
    apiKeyId?: string | null
    /** For shop messages: fills {shop_name} and {shop_phone}. */
    shopId?: string | null
    size?: string
    network?: string
    amount?: number
    /** Use this text instead of the template (Mashup has its own wording). The switches still apply. */
    message?: string
}

export interface OrderSmsDeps {
    db?: any
    send?: typeof sendSMS
}

export async function sendOrderSms(input: OrderSmsInput, deps: OrderSmsDeps = {}): Promise<boolean> {
    try {
        if (!input.recipient || isApiOrder(input.reference, input.apiKeyId)) return false

        const db = deps.db ?? (createServerClient() as any)
        const { data: row } = await db.from('admin_settings').select('value').eq('key', SMS_SETTINGS_KEY).maybeSingle()
        const settings = parseSmsSettings(row?.value)
        const key: SmsOrderKey = `${input.channel}_${input.product}`
        if (!settings.enabled[input.channel] || !settings.products[key]) return false

        let shopName: string | undefined
        let shopPhone: string | undefined
        if (input.channel === 'shop' && input.shopId) {
            const { data: shop } = await db.from('shop_profiles')
                .select('shop_name, owner_phone').eq('id', input.shopId).maybeSingle()
            // A shop owner can edit these directly, and they go out under the platform sender.
            const name = String(shop?.shop_name ?? '').trim()
            shopName = name && validateShopName(name) === null ? name : 'Your shop'
            const phone = String(shop?.owner_phone ?? '').replace(/[\s-]/g, '')
            shopPhone = /^(0|\+?233)\d{9}$/.test(phone) ? phone : undefined
        }

        // No usable shop number: drop the help line rather than end on a bare "WhatsApp".
        const template = input.channel === 'shop' && !shopPhone
            ? settings.templates[key].replace(/(Need help\?\s*)?[^.?!]*\{shop_phone\}[^.?!]*[.?!]?/g, '')
            : settings.templates[key]

        const message = input.message ?? renderSmsTemplate(template, {
            size: input.size,
            network: input.network,
            amount: input.amount === undefined ? undefined : input.amount.toFixed(2),
            recipient: input.recipient,
            reference: input.reference,
            shop_name: shopName,
            shop_phone: shopPhone,
        }).slice(0, SMS_TEMPLATE_MAX)

        const result = await (deps.send ?? sendSMS)({
            recipient: input.recipient,
            message,
            // Same order, same reference: a repeated webhook cannot text (or charge) twice.
            reference: `${key}-${input.reference}`.slice(0, 100),
            category: key,
        })
        if (!result.success) console.error(`[OrderSMS] ${key} ${input.reference}: ${result.error}`)
        return result.success
    } catch (e: any) {
        console.error(`[OrderSMS] ${input.reference}:`, e?.message)
        return false
    }
}

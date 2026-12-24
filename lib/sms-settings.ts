/**
 * Order-confirmation SMS settings. Pure (no server imports): the admin tab and the server sender
 * share the same defaults, validation and rendering, so the preview is what gets sent.
 * Stored as one JSON value in admin_settings under SMS_SETTINGS_KEY.
 */
import { BRAND } from '@/lib/brand'

export const SMS_SETTINGS_KEY = 'sms_order_settings'
export const SMS_TEMPLATE_MAX = 320

export const SMS_CHANNELS = ['web', 'shop'] as const
export const SMS_PRODUCTS = ['data', 'airtime', 'afa'] as const
export type SmsChannel = (typeof SMS_CHANNELS)[number]
export type SmsProduct = (typeof SMS_PRODUCTS)[number]
export type SmsOrderKey = `${SmsChannel}_${SmsProduct}`

export interface SmsOrderSettings {
    enabled: Record<SmsChannel, boolean>
    products: Record<SmsOrderKey, boolean>
    templates: Record<SmsOrderKey, string>
}

export const SMS_PLACEHOLDERS: Record<SmsProduct, string[]> = {
    data: ['size', 'network', 'recipient', 'reference'],
    airtime: ['amount', 'network', 'recipient', 'reference'],
    afa: ['recipient', 'reference'],
}
/** Extra placeholders a shop message can use. */
export const SMS_SHOP_PLACEHOLDERS = ['shop_name', 'shop_phone']

export const DEFAULT_SMS_TEMPLATES: Record<SmsOrderKey, string> = {
    web_data: `Your {size} {network} order for {recipient} is received and processing. Thank you for choosing ${BRAND.name}.`,
    web_airtime: `GHS {amount} airtime has been sent to {recipient}. Thank you for choosing ${BRAND.name}.`,
    web_afa: `Your AFA registration for {recipient} is received and being processed. Thank you for choosing ${BRAND.name}.`,
    shop_data: '{shop_name}: your {size} order for {recipient} is received and processing. Need help? WhatsApp {shop_phone}',
    shop_airtime: '{shop_name}: GHS {amount} airtime has been sent to {recipient}. Need help? WhatsApp {shop_phone}',
    shop_afa: '{shop_name}: your AFA registration for {recipient} is being processed. Need help? WhatsApp {shop_phone}',
}

export const SMS_ORDER_KEYS = Object.keys(DEFAULT_SMS_TEMPLATES) as SmsOrderKey[]

/** Read a stored value into a complete settings object. Anything missing or odd stays OFF / default. */
export function parseSmsSettings(raw: unknown): SmsOrderSettings {
    let v: any = raw
    if (typeof v === 'string') {
        try { v = JSON.parse(v) } catch { v = null }
    }
    const products = {} as Record<SmsOrderKey, boolean>
    const templates = {} as Record<SmsOrderKey, string>
    for (const key of SMS_ORDER_KEYS) {
        products[key] = v?.products?.[key] === true
        const t = typeof v?.templates?.[key] === 'string' ? v.templates[key].trim() : ''
        templates[key] = t && t.length <= SMS_TEMPLATE_MAX ? t : DEFAULT_SMS_TEMPLATES[key]
    }
    return {
        enabled: { web: v?.enabled?.web === true, shop: v?.enabled?.shop === true },
        products,
        templates,
    }
}

/** Placeholders in a template that would not be filled in for this message type. */
export function unknownPlaceholders(key: SmsOrderKey, template: string): string[] {
    const [channel, product] = key.split('_') as [SmsChannel, SmsProduct]
    const allowed = new Set([...SMS_PLACEHOLDERS[product], ...(channel === 'shop' ? SMS_SHOP_PLACEHOLDERS : [])])
    return [...template.matchAll(/\{([a-z_]+)\}/gi)].map(m => m[1]).filter(name => !allowed.has(name))
}

export function renderSmsTemplate(template: string, vars: Record<string, string | undefined>): string {
    return template
        .replace(/\{([a-z_]+)\}/gi, (_, name: string) => vars[name] ?? '')
        .replace(/\s{2,}/g, ' ')
        .trim()
}

/** Developer API orders never get SMS. Their references start with API- and/or carry an API key. */
export function isApiOrder(reference: string | null | undefined, apiKeyId?: string | null): boolean {
    return !!apiKeyId || String(reference ?? '').toUpperCase().startsWith('API-')
}

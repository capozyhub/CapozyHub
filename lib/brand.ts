/**
 * Single source of truth for the product's name and public URL.
 * Import from here instead of hard-coding the brand in components and metadata.
 */
export const BRAND = {
    name: 'Capozy Hub',
    /** First word, shown in the default text colour next to the accented second word. */
    nameFirst: 'Capozy',
    /** Second word, shown in the accent colour. */
    nameSecond: 'Hub',
    domain: 'capozygh.com',
    /** Where each member's storefront lives: shop.capozygh.com/<slug>. */
    shopHost: 'shop.capozygh.com',
    /** Public site URL; the env var wins so previews and local dev stay self-consistent. */
    siteUrl: (process.env.NEXT_PUBLIC_SITE_URL || 'https://capozygh.com').replace(/\/+$/, ''),
    /** Prefix on every order reference the platform generates (CZH-<time>-<random>). */
    referencePrefix: 'CZH',
    tagline: "Ghana's all-in-one platform for mobile data, airtime, results checkers and reseller tools.",
    /** What members call their balance. Never "Flexy wallet": that is the old product. */
    walletName: 'Capozy Wallet',
    /** The shared short code callers dial for USSD. */
    ussdCode: '*426*153#',
} as const

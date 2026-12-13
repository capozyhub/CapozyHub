/**
 * The names an admin can give to menu entries (products, and networks under a product).
 * Pure, so the admin form, the API and the menus all use the same rules.
 *
 * Nothing set means the default below, which is what the menus showed before names were
 * editable. A name can never be empty: clearing a box means "use the default".
 */
import { DATA_NETWORKS } from '@/lib/network-stock'

export const PRODUCTS = ['data', 'airtime', 'results', 'afa'] as const
export type Product = (typeof PRODUCTS)[number]
/** Scope of the network names every product uses while "same names for all" is on. */
export const SHARED = 'shared'
export type Scope = Product | typeof SHARED

/**
 * Which networks each product offers. Airtime has MTN, Telecel and a single AT: no iShare or
 * BigTime. Results cards and registration have no network screen.
 */
export const PRODUCT_NETWORKS: Record<Product, readonly string[]> = {
    data: DATA_NETWORKS,
    airtime: ['MTN', 'Telecel', 'AT'],
    results: [],
    afa: [],
}

/** Every network any product names (the shared list). */
export const MENU_NETWORKS: readonly string[] = [...new Set(Object.values(PRODUCT_NETWORKS).flat())]

export const PRODUCT_MAX = 16
export const NETWORK_MAX = 10
/** The most characters one USSD screen may hold. Gateways cut off past this. */
export const SCREEN_BUDGET = 160
/** The longest shop name the home screen shows (see shopLabel). */
export const SHOP_NAME_MAX = 30

/** What each product is called to the ADMIN, so the settings say exactly what is being changed. */
export const ADMIN_PRODUCT_NAMES: Record<Product, string> = {
    data: 'Data bundles',
    airtime: 'Airtime',
    results: 'Results checker (WAEC / BECE)',
    afa: 'AFA registration',
}

/**
 * What callers read, until the admin writes their own. Airtime has none on purpose: a product
 * with no caller name is not on the menu. Results checker and AFA registration carry the same
 * names the admin sees (16 characters at most, the product name limit).
 */
export const DEFAULT_PRODUCT_LABELS: Partial<Record<Product, string>> = {
    data: 'Buy a package',
    results: 'Results checker',
    afa: 'AFA registration',
}

export const DEFAULT_NETWORK_LABELS: Record<string, string> = {
    'MTN': 'Yello',
    'Telecel': 'Red',
    'AT-iShare': 'ATShare',
    'AT-BigTime': 'ATBigTym',
    'AT': 'AT',
}

/** Words Uzo does not permit on screen. Also checked on every saved name. */
export const FORBIDDEN_ON_SCREEN = /MTN|Telecel|Voda|Airtel|Tigo|iShare|BigTime|\bAT-|data|bundle|\d\s*[GM]B\b|\bGB\b|GH₵/i
const SAFE_CHARACTERS = /^[A-Za-z0-9 &+\-.,'!?()]+$/

/** Who is looking at the menu: a caller on the general menu, or one who came in through a shop code. */
export type Audience = 'normal' | 'shop'
export const AUDIENCES: readonly Audience[] = ['normal', 'shop']

export interface MenuLabels {
    /** True: every product uses the shared network names. */
    share: boolean
    products: Partial<Record<Product, string>>
    /** Keyed `${scope}|${network}`. */
    networks: Record<string, string>
    /** Products the admin has switched off, per audience. A hidden product is not on the menu. */
    hidden: Record<Audience, Product[]>
}

export const DEFAULT_MENU_LABELS: MenuLabels = { share: true, products: {}, networks: {}, hidden: { normal: [], shop: [] } }

/** The saved comma-separated list (or an array) as known products only, in menu order. */
export function parseHidden(raw: unknown): Product[] {
    const items = Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(',')
    const wanted = new Set(items.map(s => s.trim()))
    return PRODUCTS.filter(p => wanted.has(p))
}

export const serializeHidden = (products: readonly Product[]) => parseHidden([...products]).join(',')

/** The products to list for this audience: the ones the menu can sell, minus the hidden ones. */
export function visibleProducts(labels: MenuLabels, audience: Audience, available: readonly Product[]): Product[] {
    const hidden = new Set(labels.hidden[audience])
    // A product the admin has not named yet has nothing to show on the screen.
    return available.filter(p => !hidden.has(p) && productName(labels, p) !== '')
}

export const networkKey = (scope: Scope, network: string) => `${scope}|${network}`

const fit = (text: string, max: number) => (text.length > max ? text.slice(0, max).trim() : text)

export function productName(labels: MenuLabels, product: Product): string {
    return fit(labels.products[product] || DEFAULT_PRODUCT_LABELS[product] || '', PRODUCT_MAX)
}

export function networkName(labels: MenuLabels, product: Product, network: string): string {
    const own = labels.share ? undefined : labels.networks[networkKey(product, network)]
    const name = own || labels.networks[networkKey(SHARED, network)] || DEFAULT_NETWORK_LABELS[network] || 'Other'
    return fit(name, NETWORK_MAX)
}

/** What is wrong with one typed name, or null when it can be saved. */
export function nameProblem(text: string, max: number): string | null {
    if (text.length > max) return `Use ${max} characters or fewer.`
    if (!SAFE_CHARACTERS.test(text)) return 'Use letters, numbers, spaces and & + - . , \' ! ? ( ) only.'
    if (FORBIDDEN_ON_SCREEN.test(text)) return 'This word is not allowed on the screen.'
    return null
}

export interface MenuLabelRow { scope: string; network: string; label: string }

/** Database rows to the lookup the menus use. Rows for unknown scopes are ignored. */
export function rowsToMenuLabels(share: boolean, rows: MenuLabelRow[], hidden: Partial<Record<Audience, unknown>> = {}): MenuLabels {
    const labels: MenuLabels = { share, products: {}, networks: {}, hidden: { normal: parseHidden(hidden.normal), shop: parseHidden(hidden.shop) } }
    for (const row of rows) {
        const label = cleanName(String(row.label ?? ''))
        if (!label) continue
        if (row.network === '' && (PRODUCTS as readonly string[]).includes(row.scope)) {
            labels.products[row.scope as Product] = label
        } else if (row.network !== '' && (row.scope === SHARED || (PRODUCTS as readonly string[]).includes(row.scope))) {
            labels.networks[networkKey(row.scope as Scope, row.network)] = label
        }
    }
    return labels
}

/** Collapse whitespace so " a  b " is stored as "a b". */
export const cleanName = (text: string) => text.replace(/\s+/g, ' ').trim()

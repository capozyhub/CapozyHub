'use client'

import { useState } from 'react'
import { ClayButton, Notice, TextField } from '@/components/auth/fields'
import { Switch } from '@/components/ui/switch'
import { ADMIN_PRODUCT_NAMES, MENU_NETWORKS, PRODUCT_NETWORKS, PRODUCTS, SHARED, type Audience, type Product } from '@/lib/ussd/menu-labels'

export interface MenuNamesData {
    share: boolean
    hidden: Record<Audience, Product[]>
    rows: Array<{ scope: string; network: string; label: string }>
    defaults: { products: Record<string, string>; networks: Record<string, string> }
    limits: { product: number; network: number }
}

export type MenuNamesSave = { share: boolean; hidden: Record<Audience, Product[]>; rows: MenuNamesData['rows'] }

/** What each product is called on the admin screen. The callers see the names typed below. */
const PRODUCT_TITLE = ADMIN_PRODUCT_NAMES

const key = (scope: string, network: string) => `${scope}|${network}`

export function MenuNames({ data, saving, onSave }: {
    data: MenuNamesData
    saving: boolean
    onSave: (menuNames: MenuNamesSave) => Promise<boolean>
}) {
    const saved = new Map(data.rows.map(r => [key(r.scope, r.network), r.label]))
    const sharedName = (network: string) => saved.get(key(SHARED, network)) ?? data.defaults.networks[network] ?? ''
    // Every box starts with what callers see now: the saved name, else the default.
    const start = () => {
        const v: Record<string, string> = {}
        for (const p of PRODUCTS) {
            v[key(p, '')] = saved.get(key(p, '')) ?? data.defaults.products[p] ?? ''
            for (const n of PRODUCT_NETWORKS[p]) v[key(p, n)] = saved.get(key(p, n)) ?? sharedName(n)
        }
        for (const n of MENU_NETWORKS) v[key(SHARED, n)] = sharedName(n)
        return v
    }
    const [values, setValues] = useState(start)
    const [share, setShare] = useState(data.share)
    const [open, setOpen] = useState<Product>('data')
    const [hidden, setHidden] = useState<Record<Audience, Product[]>>({ normal: [...data.hidden.normal], shop: [...data.hidden.shop] })

    const isShown = (audience: Audience, product: Product) => !hidden[audience].includes(product)
    const setShown = (audience: Audience, product: Product, shown: boolean) =>
        setHidden(prev => ({
            ...prev,
            [audience]: shown ? prev[audience].filter(p => p !== product) : [...prev[audience], product],
        }))

    const set = (k: string, v: string, max: number) => setValues(prev => ({ ...prev, [k]: v.slice(0, max) }))
    const field = (id: string, label: string, k: string, max: number) => (
        <TextField
            key={k} id={id} label={label} value={values[k] ?? ''} required={false}
            onChange={v => set(k, v, max)}
            hint={`${(values[k] ?? '').length}/${max} characters. Clear it to use the default.`}
        />
    )

    const submit = (e: React.FormEvent) => {
        e.preventDefault()
        const rows: MenuNamesData['rows'] = []
        const add = (scope: string, network: string, fallback: string) => {
            const label = (values[key(scope, network)] ?? '').trim()
            // A name equal to the default is not stored, so the default can still improve later.
            if (label && label !== fallback) rows.push({ scope, network, label })
        }
        for (const p of PRODUCTS) add(p, '', data.defaults.products[p] ?? '')
        for (const n of MENU_NETWORKS) add(SHARED, n, data.defaults.networks[n])
        // Per-product names are kept even while sharing is on, so switching it off brings them back.
        for (const p of PRODUCTS) for (const n of PRODUCT_NETWORKS[p]) add(p, n, values[key(SHARED, n)]?.trim() || data.defaults.networks[n])
        return onSave({ share, hidden, rows })
    }

    const everythingHidden = (audience: Audience) => PRODUCTS.every(p => hidden[audience].includes(p))

    return (
        <section className="neu-raised rounded-[2rem] p-5 sm:p-6">
            <form className="space-y-5" onSubmit={submit}>
                <div>
                    <h2 className="font-display text-xl font-bold tracking-tight">Menu</h2>
                    <p className="text-sm text-muted-foreground">
                        What callers read on the screen, and which products they see. A product that is switched off is not on the menu at all.
                        Names are short on purpose so no option is cut off, and real network names are not allowed.
                        Saving checks that every screen still fits.
                    </p>
                </div>

                <div className="space-y-3">
                    <h3 className="font-semibold">Products</h3>
                    <div className="grid gap-4 lg:grid-cols-2">
                        {PRODUCTS.map(p => (
                            <div key={p} className="neu-raised-sm space-y-3 rounded-2xl p-4">
                                <p className="font-semibold">{PRODUCT_TITLE[p]}</p>
                                <TextField
                                    id={`name-${p}`} label="Name callers see" value={values[key(p, '')] ?? ''} required={false}
                                    onChange={v => set(key(p, ''), v, data.limits.product)}
                                    hint={`${(values[key(p, '')] ?? '').length}/${data.limits.product} characters. ${data.defaults.products[p] ? 'Clear it to use the default.' : 'Write the name callers should see. Until you do, this product is not on the menu.'}`}
                                />
                                <label className="flex items-center justify-between gap-4">
                                    <span className="text-sm font-medium">On the main menu</span>
                                    <Switch checked={isShown('normal', p)} disabled={saving} onCheckedChange={v => setShown('normal', p, v)} aria-label={`Show ${PRODUCT_TITLE[p]} on the main menu`} />
                                </label>
                                <label className="flex items-center justify-between gap-4">
                                    <span className="text-sm font-medium">On shop menus</span>
                                    <Switch checked={isShown('shop', p)} disabled={saving} onCheckedChange={v => setShown('shop', p, v)} aria-label={`Show ${PRODUCT_TITLE[p]} on shop menus`} />
                                </label>
                            </div>
                        ))}
                    </div>
                    {everythingHidden('normal') && <Notice>Every product is off on the main menu, so callers will only see &quot;not available&quot;.</Notice>}
                    {everythingHidden('shop') && <Notice>Every product is off on shop menus, so shop callers will only see &quot;not available&quot;.</Notice>}
                    {PRODUCTS.filter(p => !(values[key(p, '')] ?? '').trim() && !data.defaults.products[p]).map(p => (
                        <Notice key={p} tone="info">{PRODUCT_TITLE[p]} has no name yet, so callers do not see it. Write one above to show it.</Notice>
                    ))}
                </div>

                <label className="neu-raised-sm flex items-center justify-between gap-4 rounded-2xl p-4">
                    <span>
                        <span className="block font-semibold">Same network names for every product</span>
                        <span className="text-sm text-muted-foreground">On: airtime and the rest use the names below. Off: each product gets its own list.</span>
                    </span>
                    <Switch checked={share} disabled={saving} onCheckedChange={setShare} aria-label="Same network names for every product" />
                </label>

                {share ? (
                    <div className="space-y-3">
                        <h3 className="font-semibold">Network names (all products)</h3>
                        <div className="grid gap-4 sm:grid-cols-2">
                            {MENU_NETWORKS.map(n => field(`net-${SHARED}-${n}`, n, key(SHARED, n), data.limits.network))}
                        </div>
                    </div>
                ) : (
                    <div className="space-y-3">
                        <div role="tablist" aria-label="Product" className="flex flex-wrap gap-2">
                            {PRODUCTS.map(p => (
                                <button
                                    key={p} type="button" role="tab" aria-selected={open === p} onClick={() => setOpen(p)}
                                    className={open === p ? 'clay-gold rounded-full px-4 py-2 text-sm font-semibold' : 'neu-raised-sm rounded-full px-4 py-2 text-sm font-semibold'}
                                >
                                    {PRODUCT_TITLE[p]}
                                </button>
                            ))}
                        </div>
                        <h3 className="font-semibold">Network names for {PRODUCT_TITLE[open]}</h3>
                        <div className="grid gap-4 sm:grid-cols-2">
                            {PRODUCT_NETWORKS[open].length === 0 && <p className="text-sm text-muted-foreground">This product has no network screen, so there is nothing to name here.</p>}
                            {PRODUCT_NETWORKS[open].map(n => field(`net-${open}-${n}`, n, key(open, n), data.limits.network))}
                        </div>
                    </div>
                )}

                <Notice tone="info">Callers on a shop&apos;s menu see these names too.</Notice>
                <ClayButton type="submit" loading={saving}>Save menu</ClayButton>
            </form>
        </section>
    )
}

'use client'

import { useCallback, useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { ClayButton, Notice, TextField } from '@/components/auth/fields'
import { Switch } from '@/components/ui/switch'
import { BRAND } from '@/lib/brand'
import { MenuNames, type MenuNamesData } from './menu-names'
import { ActivationsTab, type ActivationsData } from './activations-tab'
import { ShopsTab, type UssdShop } from './shops-tab'
import { toast } from '@/lib/toast'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

interface Payment { payment_reference: string; mobile: string; price: number; status: string; created_at: string }
interface Data { settings: Record<string, string>; payments: Payment[]; secretConfigured: boolean; menuNames: MenuNamesData }
type ShopsData = ActivationsData & { shops: UssdShop[]; truncated: boolean }
type Tab = 'settings' | 'activations' | 'shops'

const TABS: Array<{ id: Tab; label: string }> = [
    { id: 'settings', label: 'Settings' },
    { id: 'activations', label: 'Activations' },
    { id: 'shops', label: 'Shops' },
]

const PAYMENT_LABEL: Record<string, string> = {
    pending: 'Waiting for payment', fulfilled: 'Paid, order created', failed: 'Paid, needs refund', expired: 'Not paid',
}

async function send(url: string, method: 'PATCH' | 'POST', body: unknown): Promise<{ ok: boolean; error?: string }> {
    try {
        const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        const result = await res.json().catch(() => ({}))
        return res.ok ? { ok: true } : { ok: false, error: result.error || 'Could not save' }
    } catch {
        return { ok: false, error: 'Something went wrong. Try again.' }
    }
}

export default function AdminUssdPage() {
    const [tab, setTab] = useState<Tab>('settings')
    const [data, setData] = useState<Data | null>(null)
    const [shops, setShops] = useState<ShopsData | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [shopsError, setShopsError] = useState<string | null>(null)
    const [fee, setFee] = useState('0')
    const [activationFee, setActivationFee] = useState('50')
    const [saving, setSaving] = useState(false)

    const load = useCallback(async () => {
        setError(null)
        try {
            const res = await fetch('/api/admin/ussd')
            const body = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(body.error || 'Could not load USSD settings')
            setData(body)
            setFee(body.settings.ussd_fee_percent ?? '0')
            setActivationFee(body.settings.ussd_shop_activation_fee ?? '50')
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Could not load USSD settings')
        }
    }, [])

    const loadShops = useCallback(async () => {
        setShopsError(null)
        try {
            const res = await fetch('/api/admin/ussd/shops')
            const body = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(body.error || 'Could not load the USSD shops')
            setShops(body)
        } catch (e) {
            setShopsError(e instanceof Error ? e.message : 'Could not load the USSD shops')
        }
    }, [])

    useEffect(() => { load() }, [load])
    // The shop figures are only fetched once someone opens a tab that needs them.
    useEffect(() => { if (tab !== 'settings' && !shops && !shopsError) loadShops() }, [tab, shops, shopsError, loadShops])

    const patch = async (body: unknown, success: string): Promise<boolean> => {
        setSaving(true)
        const result = await send('/api/admin/ussd', 'PATCH', body)
        setSaving(false)
        if (!result.ok) { toast.error(result.error || 'Could not save'); return false }
        toast.success(success)
        await load()
        return true
    }

    const manageShop = async (body: { action: string; shopId: string; code?: string }): Promise<boolean> => {
        setSaving(true)
        const result = await send('/api/admin/ussd/shops', 'POST', body)
        setSaving(false)
        if (!result.ok) { toast.error(result.error || 'Could not save'); return false }
        toast.success({ change: 'Code changed', rotate: 'New code ready', disable: 'Code switched off', enable: 'Code switched on' }[body.action] ?? 'Saved')
        await loadShops()
        return true
    }

    if (error) {
        return (
            <div className="space-y-3">
                <Notice tone="error">{error}</Notice>
                <ClayButton type="button" onClick={load}>Try again</ClayButton>
            </div>
        )
    }
    if (!data) {
        return (
            <div className="neu-raised flex justify-center rounded-[2rem] p-10">
                <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none" aria-label="Loading" />
            </div>
        )
    }

    const switches = [
        { key: 'ussd_enabled', label: 'USSD is open', note: `Callers who dial ${BRAND.ussdCode} get the menu.` },
        { key: 'ussd_storefront_mode', label: 'Guests need a shop code', note: 'Numbers without an account must enter a shop code first.' },
    ] as const

    return (
        <div className="space-y-5">
            <header className="flex flex-wrap items-end justify-between gap-4">
                <div>
                    <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">USSD</h1>
                    <p className="mt-1 text-sm text-muted-foreground">Controls for {BRAND.ussdCode} on Uzo. Packages and prices follow the Packages page: a package that is on there is on here too.</p>
                </div>
                <div className="neu-raised-sm rounded-2xl px-5 py-3 text-right">
                    <p className="text-xs font-medium text-muted-foreground">Dial code</p>
                    <p className="font-display text-2xl font-bold tracking-wider text-brand-600 dark:text-brand-500">{BRAND.ussdCode}</p>
                    <p className="text-xs text-muted-foreground">Shop callers dial {BRAND.ussdCode.replace(/#$/, '')}*CODE#</p>
                </div>
            </header>

            {!data.secretConfigured && (
                <Notice tone="error">USSD_CALLBACK_SECRET is missing or shorter than 24 characters, so every USSD request is refused.</Notice>
            )}

            <div role="tablist" aria-label="USSD sections" className="flex flex-wrap gap-2">
                {TABS.map(t => (
                    <button
                        key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
                        className={tab === t.id ? 'clay-gold rounded-full px-5 py-2 text-sm font-semibold' : 'neu-raised-sm rounded-full px-5 py-2 text-sm font-semibold'}
                    >
                        {t.label}
                    </button>
                ))}
            </div>

            {tab === 'settings' && (
                <div className="space-y-5">
                    <div className="grid items-start gap-5 lg:grid-cols-2">
                        <section className="neu-raised space-y-3 rounded-[2rem] p-6">
                            <h2 className="font-display text-xl font-bold tracking-tight">Access</h2>
                            {switches.map(s => (
                                <label key={s.key} className="neu-raised-sm flex items-center justify-between gap-4 rounded-2xl p-4">
                                    <span>
                                        <span className="block font-semibold">{s.label}</span>
                                        <span className="text-sm text-muted-foreground">{s.note}</span>
                                    </span>
                                    <Switch checked={data.settings[s.key] === 'true'} disabled={saving} onCheckedChange={v => patch({ settings: { [s.key]: v } }, 'Saved')} />
                                </label>
                            ))}
                        </section>

                        <section className="neu-raised rounded-[2rem] p-6">
                            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); patch({ settings: { ussd_fee_percent: Number(fee), ussd_shop_activation_fee: Number(activationFee) } }, 'Fees saved') }}>
                                <h2 className="font-display text-xl font-bold tracking-tight">Fees</h2>
                                <TextField id="ussd_fee" label="USSD fee (%)" value={fee} onChange={setFee} hint="Added on top of the price of every USSD sale paid by Mobile Money: data, airtime, results checker and AFA registration. Data paid from the Capozy Wallet carries it too. It is 0 unless you set one. While Moolre takes USSD payments, no USSD or payment fee is added, because Moolre takes its own." />
                                <TextField id="ussd_activation" label="Shop code activation fee (GH₵)" value={activationFee} onChange={setActivationFee} />
                                <ClayButton type="submit" loading={saving}>Save fees</ClayButton>
                            </form>
                        </section>
                    </div>

                    <MenuNames
                        key={JSON.stringify([data.menuNames.share, data.menuNames.hidden, data.menuNames.rows])}
                        data={data.menuNames}
                        saving={saving}
                        onSave={menuNames => patch({ menuNames }, 'Menu saved')}
                    />

                    <section className="neu-raised space-y-3 rounded-[2rem] p-5 sm:p-6">
                        <h2 className="font-display text-xl font-bold tracking-tight">Recent direct payments</h2>
                        {data.payments.length === 0 && <Notice tone="info">No direct USSD payments yet.</Notice>}
                        {data.payments.map(p => (
                            <div key={p.payment_reference} className="neu-raised-sm flex flex-wrap items-center justify-between gap-2 rounded-2xl p-4">
                                <div className="min-w-0">
                                    <p className="font-semibold">{p.mobile} · {formatCurrency(p.price)}</p>
                                    <p className="break-all text-sm text-muted-foreground">{p.payment_reference} · {formatDate(p.created_at)}</p>
                                </div>
                                <p className={cn('text-sm font-semibold', p.status === 'failed' && 'text-red-600 dark:text-red-400')}>{PAYMENT_LABEL[p.status] ?? p.status}</p>
                            </div>
                        ))}
                    </section>
                </div>
            )}

            {tab !== 'settings' && shopsError && (
                <div className="space-y-3">
                    <Notice tone="error">{shopsError}</Notice>
                    <ClayButton type="button" onClick={loadShops}>Try again</ClayButton>
                </div>
            )}
            {tab !== 'settings' && !shopsError && !shops && (
                <div className="neu-raised flex justify-center rounded-[2rem] p-10">
                    <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none" aria-label="Loading" />
                </div>
            )}
            {tab !== 'settings' && shops?.truncated && (
                <Notice tone="error">There are more shops or activations than this page can total, so these figures are incomplete.</Notice>
            )}
            {tab === 'activations' && shops && <ActivationsTab data={shops} />}
            {tab === 'shops' && shops && <ShopsTab shops={shops.shops} saving={saving} onAct={manageShop} />}
        </div>
    )
}

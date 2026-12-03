'use client'

import { useCallback, useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { ClayButton, Notice, TextField } from '@/components/auth/fields'
import { FOCUS } from '@/components/auth/auth-shell'
import { Switch } from '@/components/ui/switch'
import { BRAND } from '@/lib/brand'
import { toast } from '@/lib/toast'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

interface Pkg {
    id: string; network: string; size: string; price: number
    agent_price: number | null; dealer_price: number | null; ussd_enabled: boolean; is_available: boolean
}
interface Payment { payment_reference: string; mobile: string; price: number; status: string; created_at: string }
interface Data { settings: Record<string, string>; packages: Pkg[]; payments: Payment[]; secretConfigured: boolean }

const PAYMENT_LABEL: Record<string, string> = {
    pending: 'Waiting for payment', fulfilled: 'Paid, order created', failed: 'Paid, needs refund', expired: 'Not paid',
}

export default function AdminUssdPage() {
    const [data, setData] = useState<Data | null>(null)
    const [error, setError] = useState<string | null>(null)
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

    useEffect(() => { load() }, [load])

    const patch = async (body: unknown, success: string) => {
        setSaving(true)
        try {
            const res = await fetch('/api/admin/ussd', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            const result = await res.json().catch(() => ({}))
            if (!res.ok) { toast.error(result.error || 'Could not save'); return }
            toast.success(success)
            await load()
        } catch {
            toast.error('Something went wrong. Try again.')
        } finally {
            setSaving(false)
        }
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
            <header>
                <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">USSD</h1>
                <p className="mt-1 text-sm text-muted-foreground">Controls for {BRAND.ussdCode} on Uzo.</p>
            </header>

            {!data.secretConfigured && (
                <Notice tone="error">USSD_CALLBACK_SECRET is missing or shorter than 24 characters, so every USSD request is refused.</Notice>
            )}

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
                        <TextField id="ussd_fee" label="Fee on direct sales (%)" value={fee} onChange={setFee} hint="Added to the total. Shop sales use the storefront payment fee instead." />
                        <TextField id="ussd_activation" label="Shop code activation fee (GH₵)" value={activationFee} onChange={setActivationFee} />
                        <ClayButton type="submit" loading={saving}>Save fees</ClayButton>
                    </form>
                </section>
            </div>

            <section className="neu-raised space-y-3 rounded-[2rem] p-5 sm:p-6">
                <div>
                    <h2 className="font-display text-xl font-bold tracking-tight">Packages on USSD</h2>
                    <p className="text-sm text-muted-foreground">USSD uses your normal role prices, set under Packages. The number that dials gets its account&apos;s price; everyone else pays the customer price. Mobile Money never costs more than the customer price.</p>
                </div>
                {data.packages.length === 0 && <Notice>No data packages yet. Add them under Packages.</Notice>}
                {data.packages.map(p => <PackageRow key={p.id} pkg={p} disabled={saving} onToggle={(ussd_enabled) => patch({ package: { id: p.id, ussd_enabled } }, `${p.network} ${p.size} saved`)} />)}
            </section>

            <section className="neu-raised space-y-3 rounded-[2rem] p-5 sm:p-6">
                <h2 className="font-display text-xl font-bold tracking-tight">Recent direct payments</h2>
                {data.payments.length === 0 && <Notice>No direct USSD payments yet.</Notice>}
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
    )
}

function PackageRow({ pkg, disabled, onToggle }: { pkg: Pkg; disabled: boolean; onToggle: (enabled: boolean) => void }) {
    return (
        <div className="neu-raised-sm flex items-center gap-3 rounded-2xl p-4">
            <div className="min-w-0 flex-1">
                <p className="font-semibold">{pkg.network} {pkg.size}{!pkg.is_available && ' · unavailable'}</p>
                <p className="text-sm text-muted-foreground">
                    Customer {formatCurrency(pkg.price)}
                    {Number(pkg.agent_price) > 0 && ` · Agent ${formatCurrency(Number(pkg.agent_price))}`}
                    {Number(pkg.dealer_price) > 0 && ` · Dealer ${formatCurrency(Number(pkg.dealer_price))}`}
                </p>
            </div>
            <Switch aria-label={`Sell ${pkg.network} ${pkg.size} on USSD`} checked={pkg.ussd_enabled} disabled={disabled} onCheckedChange={onToggle} />
        </div>
    )
}

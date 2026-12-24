'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { ClayButton, Notice, TextField } from '@/components/auth/fields'
import { FOCUS } from '@/components/auth/auth-shell'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { BRAND } from '@/lib/brand'
import { toast } from '@/lib/toast'
import { cn, formatCurrency } from '@/lib/utils'

interface Status {
    code: string | null
    active: boolean
    approved: boolean
    fee: number
    walletBalance: number
    profitBalance: number
}

export default function ShopUssdPage() {
    const [status, setStatus] = useState<Status | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [paidFrom, setPaidFrom] = useState<'wallet' | 'profit'>('wallet')
    const [confirming, setConfirming] = useState(false)
    const [newCode, setNewCode] = useState('')
    const [busy, setBusy] = useState(false)

    const load = useCallback(async () => {
        setError(null)
        try {
            const res = await fetch('/api/shop/ussd')
            const data = await res.json().catch(() => ({}))
            if (!res.ok) throw new Error(data.error || 'We could not load your code.')
            setStatus(data)
        } catch (e) {
            setError(e instanceof Error ? e.message : 'We could not load your code.')
        }
    }, [])

    useEffect(() => { load() }, [load])

    const send = async (body: Record<string, string>, success: string) => {
        setBusy(true)
        try {
            const res = await fetch('/api/shop/ussd', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) { toast.error(data.error || 'That did not work. Try again.'); return }
            toast.success(success)
            setNewCode('')
            await load()
        } catch {
            toast.error('Something went wrong. Try again.')
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="space-y-5">
            <header>
                <Link href="/dashboard/shop" className={cn('mb-2 inline-flex items-center gap-1.5 rounded text-xs font-semibold text-muted-foreground hover:text-foreground', FOCUS)}>
                    <ArrowLeft className="h-3.5 w-3.5" /> My shop
                </Link>
                <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">Sell over USSD</h1>
                <p className="mt-1 text-sm text-muted-foreground">Customers dial {BRAND.ussdCode} and enter your shop code. No internet needed.</p>
            </header>

            {error && (
                <div className="space-y-3">
                    <Notice tone="error">{error}</Notice>
                    <ClayButton type="button" onClick={load}>Try again</ClayButton>
                </div>
            )}

            {!status && !error && (
                <div className="neu-raised flex justify-center rounded-[2rem] p-10">
                    <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none" aria-label="Loading" />
                </div>
            )}

            {status?.code && (
                <>
                    <section className="rounded-[2rem] bg-black p-6 text-white sm:p-8">
                        <p className="text-sm text-silver-200">Your shop code</p>
                        <p className="mt-1 font-display text-4xl font-bold tracking-[0.2em] text-brand-500">{status.code}</p>
                        <p className="mt-3 text-sm text-silver-100">Tell customers: dial {BRAND.ussdCode}, then enter this code.</p>
                        {!status.active && <p className="mt-3 text-sm text-red-400">This code is switched off. Contact support.</p>}
                    </section>

                    {status.active && (
                        <section className="neu-raised rounded-[2rem] p-6 sm:p-7">
                            <form onSubmit={(e) => { e.preventDefault(); send({ action: 'change', code: newCode }, 'Code changed') }} className="space-y-4">
                                <TextField id="shop_code" label="Choose a different code" value={newCode} onChange={v => setNewCode(v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4))} hint="4 letters or numbers. Free. Your old code stops working at once." />
                                <ClayButton type="submit" loading={busy}>Change code</ClayButton>
                            </form>
                        </section>
                    )}
                </>
            )}

            {status && !status.code && (
                <section className="neu-raised space-y-5 rounded-[2rem] p-6 sm:p-7">
                    <div>
                        <h2 className="font-display text-xl font-bold tracking-tight">Get a shop code</h2>
                        <p className="mt-1 text-sm text-muted-foreground">
                            {status.fee > 0 ? `One payment of ${formatCurrency(status.fee)}.` : 'No activation fee.'} Only packages you have priced are shown to your customers.
                        </p>
                    </div>
                    {!status.approved ? (
                        <Notice>Your shop needs approval before you can get a code.</Notice>
                    ) : (
                        <>
                            {status.fee > 0 && (
                                <fieldset className="grid gap-3 sm:grid-cols-2">
                                    <legend className="mb-2 text-sm font-semibold">Pay with</legend>
                                    {([['wallet', 'Wallet', status.walletBalance], ['profit', 'Shop earnings', status.profitBalance]] as const).map(([value, label, balance]) => (
                                        <button key={value} type="button" aria-pressed={paidFrom === value} onClick={() => setPaidFrom(value)}
                                            className={cn('rounded-2xl p-4 text-left', paidFrom === value ? 'neu-inset' : 'neu-raised-sm neu-press', FOCUS)}>
                                            <span className="block font-semibold">{label}</span>
                                            <span className="text-sm text-muted-foreground">{formatCurrency(balance)} available</span>
                                        </button>
                                    ))}
                                </fieldset>
                            )}
                            <ClayButton type="button" loading={busy} onClick={() => setConfirming(true)}>Get my code</ClayButton>
                        </>
                    )}
                </section>
            )}

            <Dialog open={confirming} onOpenChange={setConfirming}>
                <DialogContent>
                    <DialogHeader><DialogTitle>Activate USSD selling?</DialogTitle></DialogHeader>
                    <p className="text-sm text-muted-foreground">
                        {status && status.fee > 0
                            ? `${formatCurrency(status.fee)} will be taken from your ${paidFrom === 'wallet' ? 'wallet' : 'shop earnings'}.`
                            : 'You will get your code now.'}
                    </p>
                    <DialogFooter className="gap-2">
                        <button type="button" onClick={() => setConfirming(false)} className={cn('neu-raised-sm neu-press min-h-[3.25rem] rounded-full px-5 text-sm font-semibold', FOCUS)}>Not now</button>
                        <ClayButton type="button" onClick={() => { setConfirming(false); send({ action: 'activate', paidFrom }, 'Your shop code is ready') }}>Activate</ClayButton>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}

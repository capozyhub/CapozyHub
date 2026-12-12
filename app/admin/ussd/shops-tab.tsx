'use client'

import { useMemo, useState } from 'react'
import { ClayButton, Notice, TextField } from '@/components/auth/fields'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

export interface UssdShop {
    id: string; name: string; slug: string; owner: string; code: string; active: boolean; activatedAt: string | null
    approved: boolean; paid: { fee: number; from: string } | null
    orders: number; sales: number; lastSaleAt: string | null
}

type Filter = 'all' | 'on' | 'off'
type Pending = { kind: 'change' | 'rotate' | 'disable' | 'enable'; shop: UssdShop }

const FILTERS: Array<{ id: Filter; label: string }> = [{ id: 'all', label: 'All' }, { id: 'on', label: 'On' }, { id: 'off', label: 'Off' }]

/** Shops that have a USSD code, and what an admin can do to each code. */
export function ShopsTab({ shops, saving, onAct }: {
    shops: UssdShop[]
    saving: boolean
    /** Resolves true when the change was saved, so the dialog can close. */
    onAct: (body: { action: string; shopId: string; code?: string }) => Promise<boolean>
}) {
    const [query, setQuery] = useState('')
    const [filter, setFilter] = useState<Filter>('all')
    const [pending, setPending] = useState<Pending | null>(null)
    const [newCode, setNewCode] = useState('')

    const shown = useMemo(() => {
        const q = query.trim().toLowerCase()
        return shops.filter(s =>
            (filter === 'all' || (filter === 'on') === s.active) &&
            (!q || [s.name, s.slug, s.owner, s.code].some(v => v.toLowerCase().includes(q))))
    }, [shops, query, filter])

    const open = (p: Pending) => { setNewCode(''); setPending(p) }
    const confirm = async () => {
        if (!pending) return
        const ok = await onAct({ action: pending.kind, shopId: pending.shop.id, ...(pending.kind === 'change' ? { code: newCode } : {}) })
        if (ok) setPending(null)
    }

    const copy: Record<Pending['kind'], { title: string; body: string; button: string }> = {
        change: { title: 'Change code', body: 'The old code stops working at once. Use exactly 4 letters or numbers.', button: 'Change code' },
        rotate: { title: 'Give a new random code?', body: 'The old code stops working at once, and the owner has to share the new one with customers.', button: 'New code' },
        disable: { title: 'Switch this code off?', body: 'Callers can no longer use it, and the owner cannot switch it back on. Only you can. The code stays reserved for this shop.', button: 'Switch off' },
        enable: { title: 'Switch this code back on?', body: 'Callers can use it again straight away.', button: 'Switch on' },
    }

    return (
        <div className="space-y-5">
            <section className="neu-raised space-y-4 rounded-[2rem] p-5 sm:p-6">
                <div className="flex flex-wrap items-end gap-3">
                    <div className="min-w-0 flex-1 basis-60">
                        <TextField id="ussd_shop_search" label="Find a shop" value={query} onChange={setQuery} required={false} hint="Shop name, owner or code." />
                    </div>
                    <div role="tablist" aria-label="Filter" className="flex gap-2 pb-6">
                        {FILTERS.map(f => (
                            <button
                                key={f.id} type="button" role="tab" aria-selected={filter === f.id} onClick={() => setFilter(f.id)}
                                className={filter === f.id ? 'clay-gold rounded-full px-4 py-2 text-sm font-semibold' : 'neu-raised-sm rounded-full px-4 py-2 text-sm font-semibold'}
                            >
                                {f.label}
                            </button>
                        ))}
                    </div>
                </div>

                {shops.length === 0 && <Notice tone="info">No shop has a USSD code yet. Owners get one from their shop&apos;s USSD page.</Notice>}
                {shops.length > 0 && shown.length === 0 && <Notice tone="info">No shop matches that.</Notice>}

                {shown.map(s => (
                    <div key={s.id} className="neu-raised-sm space-y-3 rounded-2xl p-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0">
                                <p className="truncate font-semibold">{s.name}</p>
                                <p className="truncate text-sm text-muted-foreground">{s.owner} · /{s.slug}</p>
                            </div>
                            <div className="text-right">
                                <p className="font-display text-2xl font-bold tracking-[0.2em] text-brand-600 dark:text-brand-500">{s.code}</p>
                                <p className={cn('text-xs font-semibold', s.active ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400')}>
                                    {s.active ? (s.approved ? 'On' : 'On, but the shop is not approved') : 'Switched off'}
                                </p>
                            </div>
                        </div>

                        <p className="text-sm text-muted-foreground">
                            {s.activatedAt ? `Activated ${formatDate(s.activatedAt)}` : 'Activation date not recorded'}
                            {s.paid && ` · paid ${s.paid.fee === 0 ? 'nothing' : formatCurrency(s.paid.fee)} from ${s.paid.from === 'wallet' ? 'Capozy Wallet' : 'shop profit'}`}
                            {` · ${s.orders} USSD ${s.orders === 1 ? 'order' : 'orders'}`}
                            {s.orders > 0 && `, ${formatCurrency(s.sales)} sold`}
                            {s.lastSaleAt && `, last ${formatDate(s.lastSaleAt)}`}
                        </p>

                        <div className="flex flex-wrap gap-2">
                            <ClayButton type="button" variant="black" disabled={saving} onClick={() => open({ kind: 'change', shop: s })}>Change code</ClayButton>
                            <ClayButton type="button" variant="black" disabled={saving} onClick={() => open({ kind: 'rotate', shop: s })}>Random code</ClayButton>
                            {s.active
                                ? <ClayButton type="button" variant="black" disabled={saving} onClick={() => open({ kind: 'disable', shop: s })}>Switch off</ClayButton>
                                : <ClayButton type="button" disabled={saving} onClick={() => open({ kind: 'enable', shop: s })}>Switch on</ClayButton>}
                        </div>
                    </div>
                ))}
            </section>

            <Dialog open={pending !== null} onOpenChange={o => { if (!o && !saving) setPending(null) }}>
                {pending && (
                    <DialogContent>
                        <DialogHeader><DialogTitle>{copy[pending.kind].title}</DialogTitle></DialogHeader>
                        <div className="space-y-4">
                            <p className="text-sm text-muted-foreground">
                                <span className="font-semibold text-foreground">{pending.shop.name}</span> · now <span className="font-semibold tracking-widest text-foreground">{pending.shop.code}</span>. {copy[pending.kind].body}
                            </p>
                            {pending.kind === 'change' && (
                                <TextField
                                    id="ussd_new_code" label="New code" value={newCode}
                                    onChange={v => setNewCode(v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4))}
                                    hint="4 letters or numbers."
                                />
                            )}
                        </div>
                        <DialogFooter>
                            <ClayButton type="button" variant="black" disabled={saving} onClick={() => setPending(null)}>Cancel</ClayButton>
                            <ClayButton type="button" loading={saving} disabled={pending.kind === 'change' && newCode.length !== 4} onClick={confirm}>{copy[pending.kind].button}</ClayButton>
                        </DialogFooter>
                    </DialogContent>
                )}
            </Dialog>
        </div>
    )
}

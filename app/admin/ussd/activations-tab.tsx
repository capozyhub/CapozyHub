'use client'

import { Notice } from '@/components/auth/fields'
import { formatCurrency, formatDate } from '@/lib/utils'

export interface ActivationsData {
    activationFee: number
    activations: {
        count: number; free: number; total: number; fromWallet: number; fromProfit: number
        last30Days: { count: number; total: number }
        recent: Array<{ shopName: string; fee: number; paidFrom: string; at: string }>
    }
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
    return (
        <div className="neu-raised-sm rounded-2xl p-4">
            <p className="text-sm text-muted-foreground">{label}</p>
            <p className="mt-1 font-display text-2xl font-bold tracking-tight">{value}</p>
            {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
        </div>
    )
}

/** What shop owners have paid to get a USSD code. */
export function ActivationsTab({ data }: { data: ActivationsData }) {
    const a = data.activations
    return (
        <div className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Tile label="Collected in total" value={formatCurrency(a.total)} note={`${a.count} ${a.count === 1 ? 'activation' : 'activations'}${a.free > 0 ? `, ${a.free} free` : ''}`} />
                <Tile label="Last 30 days" value={formatCurrency(a.last30Days.total)} note={`${a.last30Days.count} ${a.last30Days.count === 1 ? 'activation' : 'activations'}`} />
                <Tile label="Paid from Capozy Wallet" value={formatCurrency(a.fromWallet)} />
                <Tile label="Paid from shop profit" value={formatCurrency(a.fromProfit)} />
            </div>

            <section className="neu-raised space-y-3 rounded-[2rem] p-5 sm:p-6">
                <div>
                    <h2 className="font-display text-xl font-bold tracking-tight">Recent activations</h2>
                    <p className="text-sm text-muted-foreground">The fee is {formatCurrency(data.activationFee)} now. Change it under Settings. Each row shows what that shop paid at the time.</p>
                </div>
                {a.recent.length === 0 && <Notice tone="info">No shop has activated USSD yet.</Notice>}
                {a.recent.map((r, i) => (
                    <div key={`${r.shopName}-${r.at}-${i}`} className="neu-raised-sm flex flex-wrap items-center justify-between gap-2 rounded-2xl p-4">
                        <div className="min-w-0">
                            <p className="font-semibold">{r.shopName}</p>
                            <p className="text-sm text-muted-foreground">{formatDate(r.at)} · from {r.paidFrom === 'wallet' ? 'Capozy Wallet' : 'shop profit'}</p>
                        </div>
                        <p className="font-semibold">{r.fee === 0 ? 'Free' : formatCurrency(r.fee)}</p>
                    </div>
                ))}
                <p className="text-xs text-muted-foreground">Figures start from when activations began being recorded. Activations before that are not counted.</p>
            </section>
        </div>
    )
}

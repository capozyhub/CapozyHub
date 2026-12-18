'use client'

import { useEffect, useState } from 'react'
import { PartyPopper, Snowflake, X } from 'lucide-react'
import { BRAND } from '@/lib/brand'
import type { FestiveSeason } from '@/lib/festive'

const COPY = {
    christmas: { title: 'Merry Christmas', line: 'Wishing you a joyful, peaceful holiday.', Icon: Snowflake },
    newyear: { title: 'Happy New Year', line: 'Here’s to a good year ahead.', Icon: PartyPopper },
} as const

/**
 * A dismissible greeting card. `signed` adds the brand name; it is left off shop
 * storefronts, which belong to their owners.
 */
export function Greeting({ season, signed }: { season: Exclude<FestiveSeason, 'winter'>; signed: boolean }) {
    const key = `festive-greeting:${season}`
    const [open, setOpen] = useState(false)

    useEffect(() => {
        try { setOpen(!sessionStorage.getItem(key)) } catch { setOpen(true) }
    }, [key])

    if (!open) return null

    const { title, line, Icon } = COPY[season]
    const dismiss = () => {
        setOpen(false)
        try { sessionStorage.setItem(key, '1') } catch { /* private mode: it returns on the next page load */ }
    }

    return (
        <div className="festive-overlay pointer-events-none fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom,0px)+5.5rem)] z-[45] flex justify-center lg:bottom-6">
            <div role="status" className="festive-greeting pointer-events-auto flex w-full max-w-sm items-center gap-3 rounded-full border border-brand-500/60 bg-black py-2.5 pl-2.5 pr-3 text-white shadow-[0_18px_40px_rgba(0,0,0,0.45)]">
                <span className="clay-gold flex h-11 w-11 shrink-0 items-center justify-center rounded-full">
                    <Icon className="h-5 w-5" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                    <p className="font-display text-lg font-bold leading-tight tracking-tight text-brand-400">{title}</p>
                    <p className="truncate text-xs leading-4 text-silver-200">{signed ? `From all of us at ${BRAND.name}.` : line}</p>
                </div>
                <button type="button" onClick={dismiss} aria-label="Close greeting" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-silver-200 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500">
                    <X className="h-4 w-4" />
                </button>
            </div>
        </div>
    )
}

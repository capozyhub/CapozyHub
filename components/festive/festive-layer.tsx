'use client'

import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { getFestiveArea, getFestiveSeason, type FestiveSeason } from '@/lib/festive'
import { Garland } from './garland'
import { Greeting } from './greeting'
import { SeasonCanvas } from './season-canvas'

export default function FestiveLayer() {
    const pathname = usePathname()
    const area = getFestiveArea(pathname)
    const [season, setSeason] = useState<FestiveSeason | null>(null)

    // Re-read on navigation, so a tab left open over New Year catches up without a reload.
    useEffect(() => {
        const current = getFestiveSeason(new Date())
        setSeason(current)
        const root = document.documentElement
        if (current) {
            root.setAttribute('data-festive', current)
            root.setAttribute('data-festive-area', area)
        } else {
            root.removeAttribute('data-festive')
            root.removeAttribute('data-festive-area')
        }
    }, [pathname, area])

    if (!season || area === 'admin') return null

    return (
        <>
            <SeasonCanvas fireworks={season === 'newyear'} />
            {area === 'public' && <Garland />}
            {season !== 'winter' && <Greeting key={season} season={season} signed={pathname === '/' || pathname.startsWith('/auth') || area === 'app'} />}
        </>
    )
}

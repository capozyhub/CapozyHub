'use client'

import dynamic from 'next/dynamic'

/** Keeps the overlay code out of the first load; the root layout mounts this only when the switch is on. */
const FestiveLayer = dynamic(() => import('./festive-layer'), { ssr: false })

export function FestiveGate() {
    return <FestiveLayer />
}

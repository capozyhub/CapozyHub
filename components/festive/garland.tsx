/**
 * A gold wire with twinkling bulbs and gold, silver and black baubles across the top of public
 * pages. Phones get the wire and bulbs only, so nothing hangs over the logo.
 */

const BAUBLES = {
    gold: ['#FFF0A0', '#F6A900'],
    silver: ['#FFFFFF', '#AEB8C6'],
    black: ['#5A5A5A', '#000000'],
} as const

type Tone = keyof typeof BAUBLES

const SWAGS: Tone[][] = [
    ['gold', 'silver'],
    ['black', 'gold'],
    ['silver', 'black'],
]

const BULBS = [[24, 10], [62, 18], [100, 21], [138, 18], [176, 10]] as const

function Swag({ tones, index }: { tones: Tone[]; index: number }) {
    return (
        <svg viewBox="0 0 200 62" className="h-[34px] w-[110px] shrink-0 sm:h-[62px] sm:w-[200px]">
            <path d="M0 2Q100 40 200 2" fill="none" stroke="#C99A06" strokeWidth="2" />
            {BULBS.map(([x, y], i) => (
                <circle key={x} cx={x} cy={y + 4} r="3.2" fill={i % 2 ? '#F9F9F9' : '#FEE21C'} stroke="#C99A06" strokeWidth="0.8"
                    className="festive-bulb" style={{ animationDelay: `${((index * 5 + i) % 7) * 0.33}s` }} />
            ))}
            {tones.map((tone, i) => {
                const x = i ? 144 : 56
                const drop = i ? 32 : 40
                return (
                    <g key={tone} className="hidden sm:inline">
                        <line x1={x} y1="17" x2={x} y2={drop} stroke="#C99A06" strokeWidth="1" />
                        <rect x={x - 3} y={drop - 2} width="6" height="4" rx="1" fill="#C99A06" />
                        <circle cx={x} cy={drop + 10} r="9" fill={`url(#festive-${tone})`} />
                    </g>
                )
            })}
        </svg>
    )
}

export function Garland() {
    return (
        <div aria-hidden="true" className="festive-overlay pointer-events-none fixed inset-x-0 top-0 z-40 flex overflow-hidden">
            <svg width="0" height="0" className="absolute">
                <defs>
                    {Object.entries(BAUBLES).map(([tone, [light, dark]]) => (
                        <radialGradient key={tone} id={`festive-${tone}`} cx="0.35" cy="0.3" r="0.75">
                            <stop offset="0" stopColor={light} />
                            <stop offset="1" stopColor={dark} />
                        </radialGradient>
                    ))}
                </defs>
            </svg>
            {Array.from({ length: 14 }, (_, i) => <Swag key={i} index={i} tones={SWAGS[i % SWAGS.length]} />)}
        </div>
    )
}

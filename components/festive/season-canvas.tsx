'use client'

import { useEffect, useRef } from 'react'

const SPARK_COLOURS = ['#FEE21C', '#F6C30F', '#F6A900', '#AEB8C6']

/** One canvas and one animation loop for the snowfall and, in the first week of January, the fireworks. */
export function SeasonCanvas({ fireworks }: { fireworks: boolean }) {
    const ref = useRef<HTMLCanvasElement>(null)

    useEffect(() => {
        const canvas = ref.current
        const ctx = canvas?.getContext('2d')
        if (!canvas || !ctx) return
        const root = document.documentElement
        if (root.getAttribute('data-perf') === 'lite' || matchMedia('(prefers-reduced-motion: reduce)').matches) return

        let width = 0
        let height = 0
        const resize = () => {
            const ratio = Math.min(devicePixelRatio || 1, 2)
            width = innerWidth
            height = innerHeight
            canvas.width = width * ratio
            canvas.height = height * ratio
            ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
        }
        resize()
        addEventListener('resize', resize)

        const flakes = Array.from({ length: width < 640 ? 30 : 65 }, () => ({
            x: Math.random() * width,
            y: Math.random() * height,
            r: 1 + Math.random() * 2.6,
            fall: 14 + Math.random() * 30,
            phase: Math.random() * Math.PI * 2,
        }))
        let sparks: { x: number; y: number; vx: number; vy: number; life: number; colour: string }[] = []
        const burst = () => {
            const x = width * (0.15 + Math.random() * 0.7)
            const y = height * (0.12 + Math.random() * 0.3)
            const colour = SPARK_COLOURS[Math.floor(Math.random() * SPARK_COLOURS.length)]
            for (let i = 0; i < 44; i++) {
                const angle = (i / 44) * Math.PI * 2
                const speed = 60 + Math.random() * 130
                sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 1, colour })
            }
        }
        const timers: ReturnType<typeof setTimeout>[] = []
        let repeat: ReturnType<typeof setInterval> | undefined
        if (fireworks) {
            for (const delay of [400, 900, 1500]) timers.push(setTimeout(burst, delay))
            repeat = setInterval(() => { if (!document.hidden) burst() }, 25_000)
        }

        let frame = 0
        let last = performance.now()
        const draw = (now: number) => {
            // Capped, so returning to a hidden tab does not teleport everything.
            const dt = Math.min((now - last) / 1000, 0.05)
            last = now
            ctx.clearRect(0, 0, width, height)

            // Grey-blue on the silver canvas, white on the dark one.
            ctx.fillStyle = root.classList.contains('dark') ? 'rgba(235,242,255,0.7)' : 'rgba(140,158,184,0.55)'
            ctx.globalAlpha = 1
            for (const f of flakes) {
                f.y += f.fall * dt
                f.phase += dt
                f.x += Math.sin(f.phase) * 12 * dt
                if (f.y > height + 4) { f.y = -4; f.x = Math.random() * width }
                ctx.beginPath()
                ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2)
                ctx.fill()
            }

            sparks = sparks.filter(s => s.life > 0)
            for (const s of sparks) {
                s.x += s.vx * dt
                s.y += s.vy * dt
                s.vx *= 0.97
                s.vy = s.vy * 0.97 + 90 * dt
                s.life -= dt * 0.65
                ctx.globalAlpha = Math.max(s.life, 0)
                ctx.fillStyle = s.colour
                ctx.beginPath()
                ctx.arc(s.x, s.y, 2.2, 0, Math.PI * 2)
                ctx.fill()
            }
            frame = requestAnimationFrame(draw)
        }
        frame = requestAnimationFrame(draw)

        return () => {
            cancelAnimationFrame(frame)
            removeEventListener('resize', resize)
            timers.forEach(clearTimeout)
            if (repeat) clearInterval(repeat)
            ctx.clearRect(0, 0, width, height)
        }
    }, [fireworks])

    return <canvas ref={ref} aria-hidden="true" className="festive-overlay pointer-events-none fixed inset-0 z-40 h-full w-full" />
}

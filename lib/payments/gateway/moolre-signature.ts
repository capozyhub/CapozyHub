import crypto from 'node:crypto'

/** Moolre signs "<t>.<raw body>" with the wallet secret (HMAC-SHA256, hex). */
export function signMoolre(secret: string, t: number, rawBody: string): string {
    return crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')
}

/**
 * Checks an `X-Moolre-Signature` header (`t=<unix seconds>,v1=<hex>`) against the RAW request body.
 * Constant-time compare, replay window of `toleranceSec` (default 5 minutes), any one `v1` may match.
 */
export function verifyMoolreSignature(a: {
    header: string | null
    rawBody: string
    secret: string
    nowSec?: number
    toleranceSec?: number
}): boolean {
    if (!a.header || !a.secret) return false
    const tolerance = a.toleranceSec ?? 300
    const now = a.nowSec ?? Math.floor(Date.now() / 1000)
    let t: number | null = null
    const candidates: string[] = []
    for (const part of a.header.split(',')) {
        const [k, v] = part.trim().split('=')
        if (k === 't') t = /^\d+$/.test(v ?? '') ? Number(v) : null
        else if (k === 'v1' && v) candidates.push(v)
    }
    if (t === null || candidates.length === 0) return false
    if (Math.abs(now - t) > tolerance) return false
    const expected = Buffer.from(signMoolre(a.secret, t, a.rawBody), 'hex')
    return candidates.some(c => {
        if (!/^[0-9a-f]+$/i.test(c) || c.length % 2 !== 0) return false
        const got = Buffer.from(c, 'hex')
        return got.length === expected.length && crypto.timingSafeEqual(got, expected)
    })
}

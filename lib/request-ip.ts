// lib/request-ip.ts
// The caller's IP for rate limiting, from sources the caller cannot forge.
//
// Vercel APPENDS the real connecting IP to X-Forwarded-For rather than replacing the
// header, so the LEFTMOST entry is whatever the client sent. Keying a limiter on it lets
// anyone send a fresh value per request and get unlimited attempts (audit 2026-11-25:
// /api/results-checker/retrieve, which reveals voucher PINs, was brute-forceable this way).
//
// Trust order, most specific first:
//   1. x-vercel-forwarded-for  set by Vercel itself (overwritten, never passed through from the
//                              client) to the address that connected to Vercel
//   2. x-real-ip               set by the Vercel edge to the same address
//   3. request.ip              populated by Vercel in some runtimes
//   4. x-forwarded-for, RIGHTMOST hop (the one Vercel appended)
//
// If a third-party proxy or CDN is ever put in front of Vercel, all four become that proxy's
// address and every visitor would share one rate-limit bucket. Do not do that without teaching
// this function the proxy's own trusted client-IP header (for example Cloudflare's
// cf-connecting-ip, accepted only when the request really came from that proxy).
//
// 'unknown' means no trustworthy address was found. Callers key their limiter on the string, so
// all such requests share one bucket: that is deliberately the strictest case, not a free pass.
export function getRequestIp(request: Request): string {
    const vercelIp = request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
    if (vercelIp) return vercelIp

    const realIp = request.headers.get('x-real-ip')?.trim()
    if (realIp) return realIp

    const reqIp = (request as { ip?: string }).ip
    if (reqIp) return reqIp

    const xff = request.headers.get('x-forwarded-for')
    if (xff) {
        const hops = xff.split(',').map((h) => h.trim()).filter(Boolean)
        if (hops.length > 0) return hops[hops.length - 1]
    }
    return 'unknown'
}

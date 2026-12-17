const PAYSTACK_TERMINAL = new Set(['failed', 'abandoned', 'reversed'])

export interface PaystackStatusResult {
  paystackStatus?: string
  amount?: number      // GHS
  raw?: any            // Paystack data.data — carries amount(kobo)+metadata for the processors
  via?: 'charge' | 'verify'
  unreachable?: boolean
  error?: string
}

async function paystackGet(url: string, key: string, f: typeof fetch): Promise<{ ok: boolean; data?: any }> {
  try {
    const res = await f(url, { headers: { Authorization: `Bearer ${key}` } })
    const json = await res.json()
    if (!res.ok || !json?.status || !json?.data) return { ok: false }
    return { ok: true, data: json.data }
  } catch {
    return { ok: false }
  }
}

/**
 * Charge-first, verify-confirmed status check.
 * - A `success` from `/charge/{ref}` is acted on immediately (fast path) — crediting
 *   downstream is idempotent + amount-verified, so an early success is safe.
 * - A TERMINAL charge verdict (failed/abandoned/reversed) is DESTRUCTIVE for the caller
 *   (it marks the payment failed), so it is confirmed against the authoritative
 *   `/transaction/verify/{ref}` endpoint before being treated as terminal.
 * - A non-terminal charge state falls through to `/transaction/verify/{ref}`, which is
 *   authoritative and covers redirect/checkout refs that have no charge record.
 * - `unreachable` is returned only when BOTH endpoints fail and MUST NOT be treated as
 *   terminal by callers.
 */
export async function fetchPaystackStatus(
  reference: string,
  deps: { fetch?: typeof fetch; key?: string } = {},
): Promise<PaystackStatusResult> {
  const key = deps.key ?? process.env.PAYSTACK_SECRET_KEY
  const f = deps.fetch ?? fetch
  if (!key) return { unreachable: true, error: 'Payment service unavailable' }
  const enc = encodeURIComponent(reference)

  const charge = await paystackGet(`https://api.paystack.co/charge/${enc}`, key, f)
  if (charge.ok) {
    const st: string = charge.data.status
    // Fast path: a SUCCESS from /charge is safe to act on immediately — crediting is
    // idempotent and amount-verified downstream. This preserves the speed benefit.
    // Only when /charge reports the amount: the processors refuse to credit without it, so
    // an amount-less success falls through to /transaction/verify below instead.
    if (st === 'success' && typeof charge.data.amount === 'number') {
      return {
        paystackStatus: st,
        amount: typeof charge.data.amount === 'number' ? charge.data.amount / 100 : undefined,
        raw: charge.data, via: 'charge',
      }
    }
    // A TERMINAL verdict (failed/abandoned/reversed) is DESTRUCTIVE — it will mark the
    // payment failed (unrecoverable). NEVER trust /charge alone for that: confirm against
    // the authoritative /transaction/verify endpoint first. (security fix: PAYMENT-001)
    if (PAYSTACK_TERMINAL.has(st)) {
      const verifyT = await paystackGet(`https://api.paystack.co/transaction/verify/${enc}`, key, f)
      if (verifyT.ok) {
        return {
          paystackStatus: verifyT.data.status,
          amount: typeof verifyT.data.amount === 'number' ? verifyT.data.amount / 100 : undefined,
          raw: verifyT.data, via: 'verify',
        }
      }
      // verify UNREACHABLE on a destructive terminal verdict: do NOT fail the payment on the
      // charge signal alone. Report unreachable so the caller leaves the row pending and
      // retries when verify is reachable. (strictly fail-safe — PAYMENT-001 hardening)
      return { unreachable: true, error: 'Could not reach Paystack to confirm terminal status' }
    }
    // non-terminal charge state (pending/ongoing/send_otp) — prefer authoritative verify next
  }

  const verify = await paystackGet(`https://api.paystack.co/transaction/verify/${enc}`, key, f)
  if (verify.ok) {
    return {
      paystackStatus: verify.data.status,
      amount: typeof verify.data.amount === 'number' ? verify.data.amount / 100 : undefined,
      raw: verify.data, via: 'verify',
    }
  }

  if (charge.ok) {
    return {
      paystackStatus: charge.data.status,
      amount: typeof charge.data.amount === 'number' ? charge.data.amount / 100 : undefined,
      raw: charge.data, via: 'charge',
    }
  }
  return { unreachable: true, error: 'Could not reach Paystack' }
}

'use client'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type GatewayId = 'paystack' | 'moolre'
interface FlowState { id: string; label: string; gateway: GatewayId }
interface GatewayState {
  flows: FlowState[]
  moolreConfigured: boolean
  moolreLast24h: number
  moolreFee: { samples: number; averagePercent: number; minPercent: number; maxPercent: number } | null
}

const NAMES: Record<GatewayId, string> = { paystack: 'Paystack', moolre: 'Moolre' }
const FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 dark:focus-visible:outline-brand-500'

export function GatewayToggle() {
  const [state, setState] = useState<GatewayState | null>(null)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState<{ flow: FlowState; target: GatewayId } | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/payments/gateway', { cache: 'no-store' })
      if (!res.ok) throw new Error('bad status')
      setState(await res.json())
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])
  useEffect(() => { load() }, [load])

  const confirm = async () => {
    if (!pending) return
    setSaving(true)
    try {
      const res = await fetch('/api/admin/payments/gateway', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ flow: pending.flow.id, gateway: pending.target, confirm: true }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(json.error || 'Could not switch. Try again.')
      } else {
        toast.success(`${pending.flow.label} payments now go to ${NAMES[pending.target]}.`)
        setPending(null)
        await load()
      }
    } catch {
      toast.error('Could not reach the server. Try again.')
    } finally {
      setSaving(false)
    }
  }

  if (failed && !state) {
    return (
      <div role="alert" className="neu-raised-sm rounded-3xl p-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm">Could not load the payment settings.</p>
        <button type="button" onClick={load} className={`clay-silver text-xs px-4 py-2 rounded-full ${FOCUS}`}>Try again</button>
      </div>
    )
  }
  if (!state) return <div className="neu-raised-sm rounded-3xl p-5 h-28 animate-pulse motion-reduce:animate-none" aria-hidden />

  const fee = state.moolreFee

  return (
    <section className="neu-raised rounded-[2rem] p-4 sm:p-5 space-y-4" aria-labelledby="gateway-heading">
      <div>
        <h2 id="gateway-heading" className="font-display text-xl font-bold tracking-tight">Who receives payments</h2>
        <p className="text-sm text-muted-foreground">
          Pick a gateway for each payment type. Payments already started finish where they started.
        </p>
      </div>

      {state.flows.map(flow => (
        <div key={flow.id} className="space-y-2">
          <p className="text-sm font-semibold">{flow.label} payments</p>
          <div role="group" aria-label={`${flow.label} payment gateway`} className="neu-inset rounded-2xl p-1 grid grid-cols-2 gap-1">
            {(['paystack', 'moolre'] as GatewayId[]).map(id => {
              const active = flow.gateway === id
              const blocked = id === 'moolre' && !state.moolreConfigured
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  disabled={blocked}
                  onClick={() => { if (!active) setPending({ flow, target: id }) }}
                  className={`rounded-xl px-4 py-3 text-sm font-semibold disabled:opacity-50 ${FOCUS} ${active ? 'clay-black' : 'neu-press'}`}
                >
                  {NAMES[id]}
                  {active && <span className="ml-2 text-xs font-medium text-brand-400">Live</span>}
                </button>
              )
            })}
          </div>
        </div>
      ))}

      {!state.moolreConfigured && (
        <p role="status" className="neu-inset rounded-xl px-4 py-3 text-sm">
          Moolre is not set up yet. Add the Moolre keys in Vercel to turn it on.
        </p>
      )}

      <div className="neu-inset rounded-xl px-4 py-3 text-sm space-y-1">
        <p className="font-semibold">Moolre fee</p>
        {fee ? (
          <p>
            Moolre has kept about <strong>{fee.averagePercent}%</strong> of each payment (from {fee.samples} settled payment{fee.samples === 1 ? '' : 's'}, between {fee.minPercent}% and {fee.maxPercent}%).
          </p>
        ) : (
          <p>No Moolre payment has settled yet, so the real fee is not known. Make one small live payment to see it here.</p>
        )}
        <p className="text-muted-foreground">Moolre takes its fee from each payment before it reaches you. Customer prices still use the Paystack fee setting. Do not change them until you have seen Moolre&apos;s real fee.</p>
      </div>

      <p className="text-xs text-muted-foreground">
        Wallet top-ups, shop checkout and card payments still use Paystack. {state.moolreLast24h} Moolre payment{state.moolreLast24h === 1 ? '' : 's'} started in the last 24 hours.
      </p>

      <Dialog open={pending !== null} onOpenChange={open => { if (!open && !saving) setPending(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch {pending?.flow.label} payments to {pending ? NAMES[pending.target] : ''}?</DialogTitle>
            <DialogDescription>
              New {pending?.flow.label} payments will go to {pending ? NAMES[pending.target] : ''}. Payments already started finish where they started. You can switch back at any time.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <button type="button" onClick={() => setPending(null)} disabled={saving} className={`clay-silver rounded-full px-5 py-3 text-sm font-semibold disabled:opacity-60 ${FOCUS}`}>
              Keep {pending ? NAMES[pending.flow.gateway] : ''}
            </button>
            <button type="button" onClick={confirm} disabled={saving} className={`clay-gold rounded-full px-5 py-3 text-sm font-semibold disabled:opacity-60 ${FOCUS}`}>
              {saving ? 'Switching…' : `Switch to ${pending ? NAMES[pending.target] : ''}`}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}

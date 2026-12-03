'use client'

import { useEffect, useState } from 'react'
import { ClayButton, PasswordField, TextField } from '@/components/auth/fields'
import { FOCUS } from '@/components/auth/auth-shell'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

/** Set or change the 4-digit PIN that allows wallet payment over USSD. */
export function UssdPinCard() {
    const [status, setStatus] = useState<{ hasPin: boolean; locked: boolean } | null>(null)
    const [open, setOpen] = useState(false)
    const [pin, setPin] = useState('')
    const [password, setPassword] = useState('')
    const [saving, setSaving] = useState(false)

    useEffect(() => {
        fetch('/api/user/ussd-pin')
            .then(res => (res.ok ? res.json() : null))
            .then(setStatus)
            .catch(() => setStatus(null))
    }, [])

    const close = () => { setOpen(false); setPin(''); setPassword('') }

    const save = async () => {
        setSaving(true)
        try {
            const res = await fetch('/api/user/ussd-pin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin, password }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok) { toast.error(data.error || 'We could not save your PIN.'); return }
            setStatus({ hasPin: true, locked: false })
            close()
            toast.success('Wallet PIN saved')
        } catch {
            toast.error('Something went wrong. Try again.')
        } finally {
            setSaving(false)
        }
    }

    if (!status) return null

    return (
        <section className="neu-raised-sm space-y-4 rounded-3xl p-6" aria-labelledby="ussd-pin-title">
            <div>
                <h2 id="ussd-pin-title" className="font-display text-xl font-bold tracking-tight">USSD wallet PIN</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                    {status.locked
                        ? 'Your PIN is locked after three wrong tries. Set a new one to pay from your wallet again.'
                        : status.hasPin
                            ? 'Your PIN is set. You can pay from your wallet when you dial from your account number.'
                            : 'Set a 4-digit PIN to pay from your wallet, at your own price, when you dial from your account number.'}
                </p>
            </div>
            {open ? (
                <form onSubmit={(e) => { e.preventDefault(); save() }} className="space-y-4">
                    <TextField id="ussd_pin" label="New 4-digit PIN" type="password" inputMode="numeric" autoComplete="off" value={pin} onChange={v => setPin(v.replace(/\D/g, '').slice(0, 4))} />
                    <PasswordField id="ussd_pin_password" label="Your password" autoComplete="current-password" value={password} onChange={setPassword} />
                    <ClayButton type="submit" loading={saving}>Save PIN</ClayButton>
                    <button type="button" onClick={close} className={cn('mx-auto block rounded text-sm text-muted-foreground hover:text-foreground', FOCUS)}>Cancel</button>
                </form>
            ) : (
                <ClayButton type="button" onClick={() => setOpen(true)}>{status.hasPin ? 'Change PIN' : 'Set PIN'}</ClayButton>
            )}
        </section>
    )
}

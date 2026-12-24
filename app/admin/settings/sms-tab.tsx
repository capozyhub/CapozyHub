'use client'

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Loader2, RefreshCw, Save } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
    DEFAULT_SMS_TEMPLATES, SMS_PLACEHOLDERS, SMS_PRODUCTS, SMS_SHOP_PLACEHOLDERS, SMS_TEMPLATE_MAX,
    renderSmsTemplate, type SmsChannel, type SmsOrderKey, type SmsOrderSettings,
} from '@/lib/sms-settings'

const LOW_CREDITS = 100

const CHANNEL_TEXT: Record<SmsChannel, { title: string; hint: string }> = {
    web: { title: 'Website orders', hint: 'Orders placed in the member dashboard, and direct USSD orders.' },
    shop: { title: 'Shop orders', hint: 'Orders placed on a shop page or a shop USSD code.' },
}
const PRODUCT_TEXT = {
    data: { title: 'Data bundles', when: 'Sent when the order is paid.' },
    airtime: { title: 'Airtime', when: 'Sent when you mark the order delivered.' },
    afa: { title: 'AFA registration', when: 'Sent when the registration is paid.' },
}
const SAMPLE = {
    size: '5GB', network: 'MTN', amount: '10.00', recipient: '0241234567', reference: 'CZ-1234',
    shop_name: 'Ama Data', shop_phone: '0201234567',
}

interface LogRow {
    id: string
    created_at: string
    recipient: string
    category: string
    status: 'sent' | 'failed'
    error: string | null
    provider_id: string | null
}

export function SmsSettingsTab() {
    const [settings, setSettings] = useState<SmsOrderSettings | null>(null)
    const [credits, setCredits] = useState<number | null>(null)
    const [configured, setConfigured] = useState(true)
    const [balanceError, setBalanceError] = useState('')
    const [log, setLog] = useState<LogRow[]>([])
    const [delivery, setDelivery] = useState<Record<string, string>>({})
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [dirty, setDirty] = useState(false)
    const [loadError, setLoadError] = useState('')

    const load = useCallback(async () => {
        setLoading(true)
        try {
            const res = await fetch('/api/admin/sms-settings', { cache: 'no-store' })
            const data = await res.json()
            if (!res.ok) throw new Error(data.error || 'Could not load SMS settings')
            setSettings(data.settings)
            setCredits(data.credits)
            setConfigured(data.configured)
            setBalanceError(data.balanceError || '')
            setLog(data.log)
            setDirty(false)
            setLoadError('')
        } catch (e: any) {
            setLoadError(e.message)
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => { load() }, [load])

    const change = (next: SmsOrderSettings) => { setSettings(next); setDirty(true) }

    const save = async () => {
        setSaving(true)
        try {
            const res = await fetch('/api/admin/sms-settings', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(settings),
            })
            const data = await res.json()
            if (!res.ok) throw new Error(data.error || 'Could not save')
            setSettings(data.settings)
            setDirty(false)
            toast.success('SMS settings saved')
        } catch (e: any) {
            toast.error(e.message)
        } finally {
            setSaving(false)
        }
    }

    const checkDelivery = async (row: LogRow) => {
        setDelivery(d => ({ ...d, [row.id]: 'Checking…' }))
        const res = await fetch(`/api/admin/sms-settings?delivery=${row.provider_id}`, { cache: 'no-store' })
        const data = await res.json().catch(() => ({}))
        const counts = Object.entries(data.delivery || {}).map(([k, v]) => `${v} ${k}`).join(', ')
        setDelivery(d => ({ ...d, [row.id]: res.ok ? counts || 'No report yet' : data.error || 'Could not check' }))
    }

    if (loading && !settings) {
        return <div className="neu-raised rounded-2xl p-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin" /></div>
    }
    if (!settings) {
        return (
            <div className="neu-raised rounded-2xl p-6 text-sm space-y-3">
                <p>{loadError}</p>
                <Button size="sm" onClick={load}>Try again</Button>
            </div>
        )
    }

    return (
        <div className="space-y-4">
            <div className="neu-raised rounded-2xl p-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                    <p className="text-xs font-semibold text-muted-foreground">SMS credits left</p>
                    <p className="text-2xl font-bold font-display">{credits ?? '—'}</p>
                    {!configured && <p className="text-xs text-red-500">SMS is off: no API key is set on the server.</p>}
                    {configured && balanceError && <p className="text-xs text-red-500">{balanceError}</p>}
                    {credits !== null && credits < LOW_CREDITS && (
                        <p className="text-xs text-amber-600 dark:text-amber-400">Running low. Messages stop when credits run out.</p>
                    )}
                </div>
                <div className="flex gap-2">
                    <Button variant="outline" size="sm" onClick={load} disabled={loading} className="gap-2">
                        <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
                    </Button>
                    <Button size="sm" onClick={save} disabled={saving || !dirty} className="gap-2">
                        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                        Save SMS settings
                    </Button>
                </div>
            </div>

            <p className="text-xs text-muted-foreground">
                Every confirmation uses your SMS credits. Developer API orders are never texted.
            </p>

            {(['web', 'shop'] as SmsChannel[]).map(channel => (
                <section key={channel} className="neu-raised rounded-2xl p-5 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                        <div>
                            <h3 className="font-bold font-display">{CHANNEL_TEXT[channel].title}</h3>
                            <p className="text-xs text-muted-foreground">{CHANNEL_TEXT[channel].hint}</p>
                        </div>
                        <Switch
                            aria-label={`${CHANNEL_TEXT[channel].title} confirmations`}
                            checked={settings.enabled[channel]}
                            onCheckedChange={on => change({ ...settings, enabled: { ...settings.enabled, [channel]: on } })}
                        />
                    </div>

                    {settings.enabled[channel] && SMS_PRODUCTS.map(product => {
                        const key: SmsOrderKey = `${channel}_${product}`
                        const template = settings.templates[key]
                        const preview = renderSmsTemplate(template, SAMPLE)
                        const names = [...SMS_PLACEHOLDERS[product], ...(channel === 'shop' ? SMS_SHOP_PLACEHOLDERS : [])]
                        return (
                            <div key={key} className="neu-inset rounded-xl p-4 space-y-2">
                                <div className="flex items-center justify-between gap-3">
                                    <div>
                                        <p className="text-sm font-semibold">{PRODUCT_TEXT[product].title}</p>
                                        <p className="text-xs text-muted-foreground">{PRODUCT_TEXT[product].when}</p>
                                    </div>
                                    <Switch
                                        aria-label={`${PRODUCT_TEXT[product].title} confirmations`}
                                        checked={settings.products[key]}
                                        onCheckedChange={on => change({ ...settings, products: { ...settings.products, [key]: on } })}
                                    />
                                </div>
                                {settings.products[key] && (
                                    <>
                                        <Textarea
                                            aria-label={`${PRODUCT_TEXT[product].title} message`}
                                            value={template}
                                            maxLength={SMS_TEMPLATE_MAX}
                                            rows={3}
                                            onChange={e => change({ ...settings, templates: { ...settings.templates, [key]: e.target.value } })}
                                        />
                                        <p className="text-[11px] text-muted-foreground">
                                            You can use {names.map(n => `{${n}}`).join(' ')}
                                        </p>
                                        <p className="text-xs">
                                            <span className="text-muted-foreground">Preview: </span>{preview}
                                        </p>
                                        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                                            <span>{preview.length} characters, about {Math.max(1, Math.ceil(preview.length / 160))} SMS</span>
                                            <button
                                                type="button"
                                                className="underline"
                                                onClick={() => change({ ...settings, templates: { ...settings.templates, [key]: DEFAULT_SMS_TEMPLATES[key] } })}
                                            >
                                                Use the standard message
                                            </button>
                                        </div>
                                    </>
                                )}
                            </div>
                        )
                    })}
                </section>
            ))}

            <section className="neu-raised rounded-2xl p-5 space-y-3">
                <div>
                    <h3 className="font-bold font-display">Recent messages</h3>
                    <p className="text-xs text-muted-foreground">The last 50 sends from the whole platform.</p>
                </div>
                {log.length === 0 && <p className="text-sm text-muted-foreground">Nothing sent yet.</p>}
                <ul className="space-y-2">
                    {log.map(row => (
                        <li key={row.id} className="neu-inset rounded-xl p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold">{row.recipient}</span>
                            <span className="text-muted-foreground">{row.category.replace('_', ' ')}</span>
                            <span className="text-muted-foreground">{new Date(row.created_at).toLocaleString('en-GB')}</span>
                            <span className={row.status === 'sent' ? '' : 'text-red-500'}>
                                {row.status === 'sent' ? (row.error ? `Sent, ${row.error}` : 'Sent') : row.error || 'Failed'}
                            </span>
                            {row.provider_id && (
                                delivery[row.id]
                                    ? <span>{delivery[row.id]}</span>
                                    : <button type="button" className="underline" onClick={() => checkDelivery(row)}>Check delivery</button>
                            )}
                        </li>
                    ))}
                </ul>
            </section>
        </div>
    )
}

import assert from 'node:assert/strict'
import { festiveBootScript, getFestiveArea, getFestiveSeason } from '../lib/festive'

const on = (iso: string) => getFestiveSeason(new Date(iso), true)

assert.equal(on('2026-11-30T23:59:59Z'), null)
assert.equal(on('2026-12-01T00:00:00Z'), 'christmas')
assert.equal(on('2026-12-31T23:59:59Z'), 'christmas')
assert.equal(on('2027-01-01T00:00:00Z'), 'newyear')
assert.equal(on('2027-01-07T23:59:59Z'), 'newyear')
assert.equal(on('2027-01-08T00:00:00Z'), 'winter')
assert.equal(on('2027-02-01T23:59:59Z'), 'winter')
assert.equal(on('2027-02-02T00:00:00Z'), null)
assert.equal(on('2027-07-15T12:00:00Z'), null)
assert.equal(on('2030-12-25T12:00:00Z'), 'christmas', 'repeats every year')
assert.equal(getFestiveSeason(new Date('2026-12-25T12:00:00Z'), false), null, 'switch off')

assert.equal(getFestiveArea('/'), 'public')
assert.equal(getFestiveArea('/auth'), 'public')
assert.equal(getFestiveArea('/some-shop'), 'public')
assert.equal(getFestiveArea('/dashboard/wallet'), 'app')
assert.equal(getFestiveArea('/developers'), 'app')
assert.equal(getFestiveArea('/admin'), 'admin')
assert.equal(getFestiveArea('/admin-supplies'), 'public', 'a shop slug is not the admin console')

// The pre-paint script must agree with getFestiveSeason on every day of a leap year.
const boot = new Function('document', 'location', 'Date', festiveBootScript())
for (let day = Date.UTC(2028, 0, 1); day < Date.UTC(2029, 0, 1); day += 86_400_000) {
    const attrs: Record<string, string> = {}
    class FixedDate extends Date {
        constructor() { super(day) }
    }
    boot(
        { documentElement: { setAttribute: (k: string, v: string) => { attrs[k] = v } } },
        { pathname: '/dashboard' },
        FixedDate,
    )
    assert.equal(attrs['data-festive'] ?? null, getFestiveSeason(new Date(day), true), new Date(day).toISOString())
    assert.equal(attrs['data-festive-area'] ?? null, attrs['data-festive'] ? 'app' : null)
}

console.log('festive season: all checks passed')

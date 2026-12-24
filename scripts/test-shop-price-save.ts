/**
 * Guard test: saving shop prices can never leave a shop with fewer prices because something failed.
 * Run: npx tsx scripts/test-shop-price-save.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { replaceShopPrices } from '../lib/shop-price-save'

function fakeDb(fail: { upsert?: boolean; delete?: boolean } = {}) {
    const calls: string[] = []
    const db = {
        from: () => ({
            upsert: async (rows: any[], opts: any) => {
                calls.push(`upsert ${rows.map(r => r.package_id).join('+')} ${opts.onConflict}`)
                return { error: fail.upsert ? { message: 'x' } : null }
            },
            delete: () => {
                const q: any = {
                    eq: (_c: string, v: string) => { calls.push(`delete shop=${v}`); return q },
                    not: (c: string, op: string, v: string) => { calls.push(`keep ${c} ${op} ${v}`); return q },
                    then: (ok: any) => ok({ error: fail.delete ? { message: 'x' } : null }),
                }
                return q
            },
        }),
    }
    return { db, calls }
}
const rows = [{ package_id: 'p1' }, { package_id: 'p2' }]

async function main() {
    {
        const { db, calls } = fakeDb()
        assert.equal((await replaceShopPrices(db, 'S', rows)).ok, true)
        assert.deepEqual(calls, ['upsert p1+p2 shop_id,package_id', 'delete shop=S', 'keep package_id in (p1,p2)'], 'writes first, then removes the rest')
    }
    {
        const { db, calls } = fakeDb({ upsert: true })
        assert.equal((await replaceShopPrices(db, 'S', rows)).ok, false)
        assert.equal(calls.length, 1, 'a failed write deletes nothing')
    }
    {
        const { db } = fakeDb({ delete: true })
        assert.equal((await replaceShopPrices(db, 'S', rows)).ok, false)
    }

    // The page must not read shop_pricing from the browser: members have no SELECT on it.
    const page = readFileSync('app/dashboard/shop/pricing/page.tsx', 'utf8')
    assert.ok(!page.includes("from('shop_pricing')"), 'saved prices come from the server')
    // The route refuses an empty list before it writes anything.
    const route = readFileSync('app/api/shop/pricing/route.ts', 'utf8')
    const guard = route.indexOf('At least one item must have a valid price')
    assert.ok(guard > 0 && guard < route.indexOf('replaceShopPrices('), 'the empty-list check comes before the write')
    console.log('shop-price-save: all ok')
}
main().catch(e => { console.error(e); process.exit(1) })

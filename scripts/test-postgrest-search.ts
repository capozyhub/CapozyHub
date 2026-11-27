// scripts/test-postgrest-search.ts
//
// Admin searches are interpolated into PostgREST `.or()` filters. The term must reach the
// database exactly as typed (names with apostrophes, accents, hyphens) while never being able
// to add, close or reorder filter conditions. Also covers the client-IP trust order and the
// provider-amount guard that sit next to it in the same review.
import { ilikeContains, orIlikeContains, parseSearchTerm } from '@/lib/postgrest-search'
import { getRequestIp } from '@/lib/request-ip'
import { hasProviderAmount } from '@/lib/payment-amount'

function check(actual: unknown, expected: unknown, label: string) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
}

// ── parseSearchTerm ─────────────────────────────────────────────────────────
check(parseSearchTerm(null), { ok: true, term: null }, 'null is no search')
check(parseSearchTerm('   '), { ok: true, term: null }, 'blank is no search')
check(parseSearchTerm("  O'Brien "), { ok: true, term: "O'Brien" }, 'apostrophe kept, trimmed')
check(parseSearchTerm('Ama-Serwaa’s Aké'), { ok: true, term: 'Ama-Serwaa’s Aké' }, 'accents and curly quote kept')
check(parseSearchTerm('+233 24 123 4567'), { ok: true, term: '+233 24 123 4567' }, 'phone with spaces kept')
check(parseSearchTerm('a'.repeat(61)).ok, false, 'over 60 characters refused, not cut')
check(parseSearchTerm('a'.repeat(60)).ok, true, '60 characters allowed')
check(parseSearchTerm('bad\u0000term').ok, false, 'control characters refused')

// ── ilikeContains: the term is data, never syntax ───────────────────────────
check(ilikeContains('email', 'kofi'), 'email.ilike."%kofi%"', 'plain term')
check(ilikeContains('first_name', "O'Brien"), `first_name.ilike."%O'Brien%"`, 'apostrophe passes through')
// A comma or bracket cannot end the condition: it stays inside the quotes.
check(ilikeContains('email', 'a),(role.eq.admin'), 'email.ilike."%a),(role.eq.admin%"', 'filter syntax stays inside quotes')
// A double quote is escaped so it cannot close the quoted value early.
check(ilikeContains('email', 'x"y'), 'email.ilike."%x\\"y%"', 'double quote escaped')
// LIKE wildcards match themselves; the backslash is doubled for the PostgREST layer.
check(ilikeContains('email', '50%'), 'email.ilike."%50\\\\%%"', 'percent escaped for LIKE')
check(ilikeContains('email', 'a_b'), 'email.ilike."%a\\\\_b%"', 'underscore escaped for LIKE')
check(ilikeContains('email', 'a\\b'), 'email.ilike."%a\\\\\\\\b%"', 'backslash escaped for LIKE and PostgREST')
check(orIlikeContains(['a', 'b'], 'x'), 'a.ilike."%x%",b.ilike."%x%"', 'columns joined with a comma')

// ── getRequestIp ────────────────────────────────────────────────────────────
const req = (h: Record<string, string>) => new Request('https://example.test/', { headers: h })
check(getRequestIp(req({ 'x-vercel-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '9.9.9.9, 3.3.3.3' })), '1.1.1.1', 'vercel header wins')
check(getRequestIp(req({ 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '9.9.9.9, 3.3.3.3' })), '2.2.2.2', 'x-real-ip next')
check(getRequestIp(req({ 'x-forwarded-for': '9.9.9.9, 3.3.3.3' })), '3.3.3.3', 'rightmost forwarded hop, not the client-controlled leftmost')
check(getRequestIp(req({})), 'unknown', 'no header is unknown')

// ── hasProviderAmount ───────────────────────────────────────────────────────
check(hasProviderAmount(1500), true, 'positive number')
check(hasProviderAmount(0), false, 'zero (a missing amount used to arrive as 0)')
check(hasProviderAmount(undefined), false, 'undefined')
check(hasProviderAmount(NaN), false, 'NaN')
check(hasProviderAmount('1500'), false, 'string')
check(hasProviderAmount(-5), false, 'negative')

console.log('postgrest-search / request-ip / payment-amount: ok')

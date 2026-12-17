/**
 * Guard: the shop data total (checkout, processor and USSD list all use it).
 * A web sale carries the Paystack fee only; a USSD sale adds the admin's USSD fee on the shop price.
 */
import assert from 'node:assert/strict'
import { shopDataTotal, resolveUssdFeePercent, ussdFeeOf } from '../lib/shop-checkout'

// Web sale: exactly what checkout charged before the USSD fee existed.
assert.equal(shopDataTotal(10, 1.95).totalPesewas, Math.round((10 + 0.2) * 100)) // 0.195 rounds to 0.2 (see below)
assert.equal(shopDataTotal(10, 1.95, 0).ussdFee, 0)

// A zero or missing USSD percent never changes the web total.
assert.equal(shopDataTotal(25, 1.95, 0).totalPesewas, shopDataTotal(25, 1.95).totalPesewas)

// USSD sale: fee is a percent of the shop price, rounded to the pesewa, added on top.
const t = shopDataTotal(20, 1.95, 3)
assert.equal(t.paystackFee, 0.39)
assert.equal(t.ussdFee, 0.6)
assert.equal(t.totalPesewas, 2099)

// The USSD total is never below the web total for the same price.
for (const price of [1, 4.5, 9.99, 50, 120.5]) {
    assert.ok(shopDataTotal(price, 1.95, 2).totalPesewas >= shopDataTotal(price, 1.95).totalPesewas)
}

// The USSD fee percent: a saved value wins (a saved 0 is "no fee"), a never-saved one follows the shop Paystack fee.
assert.equal(resolveUssdFeePercent(undefined, 1.95), 1.95)
assert.equal(resolveUssdFeePercent(null, 1.95), 1.95)
assert.equal(resolveUssdFeePercent('', 1.95), 1.95)
assert.equal(resolveUssdFeePercent('abc', 1.95), 1.95)
assert.equal(resolveUssdFeePercent('-1', 1.95), 1.95)
assert.equal(resolveUssdFeePercent('0', 1.95), 0)
assert.equal(resolveUssdFeePercent(0, 1.95), 0)
assert.equal(resolveUssdFeePercent('2.5', 1.95), 2.5)

// The fee on any amount (airtime, voucher subtotal, AFA price) is rounded to the pesewa.
assert.equal(ussdFeeOf(10, 1.95), 0.2)
assert.equal(ussdFeeOf(50, 1.95), 0.98)
assert.equal(ussdFeeOf(10, 0), 0)
assert.equal(ussdFeeOf(100, 3), 3)
// It matches what the data total adds, so every product rounds the same way.
for (const price of [1, 4.5, 9.99, 50, 120.5]) {
    assert.equal(ussdFeeOf(price, 1.95), shopDataTotal(price, 1.95, 1.95).ussdFee)
}

console.log('shop data total: ok')

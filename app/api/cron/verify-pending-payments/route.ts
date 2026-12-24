import { NextRequest, NextResponse } from 'next/server'
import { validateCronAuth } from '@/lib/cron-utils'
import { runPendingPaymentCheck } from '@/lib/pending-payment-runner'
import { createServerClient } from '@/lib/supabase'
import { reconcileUssdPayments } from '@/lib/ussd/reconcile'
import { sweepShopPayments } from '@/lib/shop-payment-sweep'
import { sweepMoolrePayments, liveRecoveryDeps } from '@/lib/payments/moolre-recovery'

export async function GET(request: NextRequest) {
  const authError = validateCronAuth(request)
  if (authError) return authError

  try {
    const result = await runPendingPaymentCheck({
      limit: 20,
      olderThanMinutes: 5,
      concurrency: 5,
      // ageOutHours resolved from admin_settings (default 24)
    })
    // Direct USSD purchases have no wallet_payments row, so they are swept separately.
    const ussd = await reconcileUssdPayments(createServerClient()).catch((e) => {
      console.error('[cron/verify-pending-payments] USSD sweep failed:', e)
      return null
    })
    // Shop sales paid through Moolre: ask Moolre about any still unfinished.
    const moolre = await sweepMoolrePayments(createServerClient(), liveRecoveryDeps).catch((e) => {
      console.error('[cron/verify-pending-payments] Moolre sweep failed:', e)
      return null
    })
    // Storefront payments (SHOP-, SHOPAFA-, RC-) have no wallet_payments row either: recover any
    // that Paystack confirmed but we never finished.
    const shop = await sweepShopPayments(createServerClient()).catch((e) => {
      console.error('[cron/verify-pending-payments] shop sweep failed:', e)
      return null
    })
    // Surface systemic failures as non-200 so the external scheduler (cronjob.org) flags them
    // instead of seeing a perpetual green run with verified:0.
    const failed = result.hadSystemicError || !!shop?.unreachable
    return NextResponse.json(
      { success: !failed, ...result, ussd, moolre, shop },
      { status: failed ? 500 : 200 },
    )
  } catch (error) {
    console.error('[cron/verify-pending-payments]', error)
    return NextResponse.json({ success: false, error: 'Internal error' }, { status: 500 })
  }
}

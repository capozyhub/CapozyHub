/**
 * Moolre's Callback URL (the result of each payment we start). The account Webhook URL is
 * /api/webhooks/moolre. Both send signed messages and are handled by the same code.
 */
export { POST } from '@/app/api/webhooks/moolre/route'

-- The admin's USSD fee now applies to airtime, results checker and AFA registration sold by USSD
-- through a shop (Mobile Money), as it already did for data.
--
-- 1. An AFA registration is saved BEFORE its charge. The USSD fee it was quoted is saved with it,
--    so the payment webhook can check the amount from the server's own row, never from metadata.
-- 2. The USSD fee used to be saved as 0. It now starts at the shop Paystack fee (1.95% unless the
--    admin set a global one). Only the untouched 0 is moved; any other saved value is left alone.

ALTER TABLE public.shop_afa_pending_orders
  ADD COLUMN IF NOT EXISTS ussd_fee numeric(10,2) NOT NULL DEFAULT 0;

UPDATE public.admin_settings
   SET value = '"1.95"'::jsonb
 WHERE key = 'ussd_fee_percent'
   AND value = '"0"'::jsonb;

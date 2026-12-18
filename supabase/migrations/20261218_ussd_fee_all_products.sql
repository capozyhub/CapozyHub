-- The admin's USSD fee now applies to airtime, results checker and AFA registration sold by USSD
-- through a shop (Mobile Money), as it already did for data. The fee is 0 unless the admin sets one.
--
-- An AFA registration is saved BEFORE its charge. The USSD fee it was quoted is saved with it,
-- so the payment webhook can check the amount from the server's own row, never from metadata.

ALTER TABLE public.shop_afa_pending_orders
  ADD COLUMN IF NOT EXISTS ussd_fee numeric(10,2) NOT NULL DEFAULT 0;

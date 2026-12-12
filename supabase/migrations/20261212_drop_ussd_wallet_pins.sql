-- Wallet PIN removed from USSD (owner decision, 2026-12-12): Capozy Wallet pays by dialling number.
-- Nothing reads these any more.
DROP FUNCTION IF EXISTS public.take_ussd_pin_attempt(uuid);
DROP TABLE IF EXISTS public.ussd_wallet_pins;
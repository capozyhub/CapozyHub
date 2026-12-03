-- USSD on Uzo.
--
-- The old gateway echoed the menu state back on every key press. Uzo does not, so the state is
-- kept on the session row. Direct (non-shop) MoMo sales are parked in ussd_pending_orders
-- until Paystack confirms them. Wallet payment over USSD needs a PIN the member sets in the
-- dashboard, because the gateway's requests are unsigned and signup phone numbers are unverified.

ALTER TABLE public.ussd_sessions ADD COLUMN IF NOT EXISTS state jsonb;

ALTER TABLE public.ussd_pending_orders ADD COLUMN IF NOT EXISTS payment_reference text;
CREATE UNIQUE INDEX IF NOT EXISTS ussd_pending_orders_payment_reference_key
  ON public.ussd_pending_orders (payment_reference);

CREATE TABLE IF NOT EXISTS public.ussd_wallet_pins (
  user_id         uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  pin_hash        text NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Server only: RLS on with no policies, and no table privileges for browser roles.
ALTER TABLE public.ussd_wallet_pins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ussd_wallet_pins FROM anon, authenticated;
GRANT ALL ON public.ussd_wallet_pins TO service_role;

-- Spends one PIN attempt BEFORE the PIN is compared, so parallel guesses cannot get more than
-- three tries between them. Returns the hash while attempts remain, NULL when locked or unset.
CREATE OR REPLACE FUNCTION public.take_ussd_pin_attempt(p_user_id uuid)
 RETURNS text
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  UPDATE public.ussd_wallet_pins
     SET failed_attempts = failed_attempts + 1
   WHERE user_id = p_user_id
     AND failed_attempts < 3
  RETURNING pin_hash;
$function$;

REVOKE ALL ON FUNCTION public.take_ussd_pin_attempt(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.take_ussd_pin_attempt(uuid) TO service_role;

-- A leftover from the old gateway that was still callable with the public key.
DO $$
BEGIN
  IF to_regprocedure('public.claim_ussd_callback_retry(uuid, integer)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.claim_ussd_callback_retry(uuid, integer) FROM PUBLIC, anon, authenticated;
  END IF;
END $$;

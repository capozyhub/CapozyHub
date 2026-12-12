-- Spends one code attempt BEFORE the code is sent to Paystack, in a single statement, so
-- parallel guesses cannot get more than p_max tries between them. Returns the attempts used
-- so far, or NULL when the charge is used, expired, locked, or belongs to another number.
CREATE OR REPLACE FUNCTION public.take_ussd_otp_attempt(p_reference text, p_mobile text, p_max integer)
 RETURNS integer
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  UPDATE public.ussd_otp_charges
     SET attempts = attempts + 1
   WHERE reference = p_reference
     AND mobile = p_mobile
     AND used = false
     AND attempts < p_max
     AND expires_at > now()
  RETURNING attempts;
$function$;

REVOKE ALL ON FUNCTION public.take_ussd_otp_attempt(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.take_ussd_otp_attempt(text, text, integer) TO service_role;
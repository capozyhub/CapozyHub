-- Gives back a code attempt when Paystack could not be reached, so an outage cannot lock a
-- valid charge. Only for an open charge that belongs to this number.
CREATE OR REPLACE FUNCTION public.refund_ussd_otp_attempt(p_reference text, p_mobile text)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  UPDATE public.ussd_otp_charges
     SET attempts = greatest(attempts - 1, 0)
   WHERE reference = p_reference AND mobile = p_mobile AND used = false;
$function$;

REVOKE ALL ON FUNCTION public.refund_ussd_otp_attempt(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_ussd_otp_attempt(text, text) TO service_role;
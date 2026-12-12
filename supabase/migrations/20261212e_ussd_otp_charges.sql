-- Charges that Paystack asked an OTP for (a first-time Mobile Money payer). The session has
-- already ended when this happens, so the payer dials again and enters the code. One row per
-- charge, matched by the number that was charged. Server only. The OTP itself is never stored.
CREATE TABLE IF NOT EXISTS public.ussd_otp_charges (
  reference  text PRIMARY KEY,
  mobile     text NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  used       boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ussd_otp_charges_mobile_idx ON public.ussd_otp_charges (mobile, expires_at DESC);

ALTER TABLE public.ussd_otp_charges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ussd_otp_charges FROM anon, authenticated;
GRANT ALL ON public.ussd_otp_charges TO service_role;
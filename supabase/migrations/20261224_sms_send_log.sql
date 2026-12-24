-- What was texted, and whether the provider accepted it. No message text: it can carry PINs.
CREATE TABLE IF NOT EXISTS public.sms_send_log (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  recipient text NOT NULL,
  category text NOT NULL DEFAULT 'other',
  reference text,
  message_length integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('sent', 'failed')),
  error text,
  provider_id text
);

CREATE INDEX IF NOT EXISTS sms_send_log_created_at_idx ON public.sms_send_log (created_at DESC);
CREATE INDEX IF NOT EXISTS sms_send_log_recipient_idx ON public.sms_send_log (recipient);

-- Server only: written and read with the service role. No policies, no client grants.
ALTER TABLE public.sms_send_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sms_send_log FROM anon, authenticated;

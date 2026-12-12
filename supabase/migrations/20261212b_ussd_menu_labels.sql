-- Admin-editable USSD menu names (products, and networks under a product).
-- scope is a product (data, airtime, results, afa) or 'shared' for the network names every
-- product uses while ussd_share_network_names is on. network is '' for a product's own name.
-- Nothing set means the defaults in lib/ussd/menu-labels.ts.

CREATE TABLE IF NOT EXISTS public.ussd_menu_labels (
  scope      text NOT NULL CHECK (scope IN ('data', 'airtime', 'results', 'afa', 'shared')),
  network    text NOT NULL DEFAULT '' CHECK (network IN ('', 'MTN', 'Telecel', 'AT-iShare', 'AT-BigTime')),
  label      text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 16),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, network),
  CHECK (scope <> 'shared' OR network <> '')
);

-- Server only: RLS on with no policies, and no table privileges for browser roles.
ALTER TABLE public.ussd_menu_labels ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ussd_menu_labels FROM anon, authenticated;
GRANT ALL ON public.ussd_menu_labels TO service_role;

-- Replaces the whole set in one transaction, so a menu never sees half of a save.
CREATE OR REPLACE FUNCTION public.replace_ussd_menu_labels(p_rows jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  DELETE FROM public.ussd_menu_labels WHERE true;
  INSERT INTO public.ussd_menu_labels (scope, network, label)
  SELECT r.scope, r.network, r.label
    FROM jsonb_to_recordset(p_rows) AS r(scope text, network text, label text);
END;
$function$;

REVOKE ALL ON FUNCTION public.replace_ussd_menu_labels(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_ussd_menu_labels(jsonb) TO service_role;

INSERT INTO public.admin_settings (key, value)
VALUES ('ussd_share_network_names', '"true"'::jsonb)
ON CONFLICT (key) DO NOTHING;
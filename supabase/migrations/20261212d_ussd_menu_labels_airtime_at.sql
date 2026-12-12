-- Airtime has a single AT network (no iShare or BigTime), so its menu name needs a key too.
ALTER TABLE public.ussd_menu_labels DROP CONSTRAINT IF EXISTS ussd_menu_labels_network_check;
ALTER TABLE public.ussd_menu_labels ADD CONSTRAINT ussd_menu_labels_network_check
  CHECK (network IN ('', 'MTN', 'Telecel', 'AT-iShare', 'AT-BigTime', 'AT'));
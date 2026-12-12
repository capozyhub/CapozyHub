-- USSD admin tools: a record of what each shop paid to activate USSD, and USSD sales per shop.
--
-- ussd_activations is server only (RLS on, no browser privileges), so an owner cannot edit what
-- they paid. activate_shop_ussd writes the row in the same transaction as the debit.

CREATE TABLE IF NOT EXISTS public.ussd_activations (
  shop_id    uuid PRIMARY KEY REFERENCES public.shop_profiles(id) ON DELETE CASCADE,
  owner_id   uuid NOT NULL,
  fee        numeric(12,2) NOT NULL CHECK (fee >= 0),
  paid_from  text NOT NULL CHECK (paid_from IN ('wallet', 'profit')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ussd_activations_created ON public.ussd_activations (created_at DESC);

ALTER TABLE public.ussd_activations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ussd_activations FROM anon, authenticated;
GRANT ALL ON public.ussd_activations TO service_role;

-- Same function as before, plus the ussd_activations row.
CREATE OR REPLACE FUNCTION public.activate_shop_ussd(p_owner_id uuid, p_paid_from text, p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
    v_shop       shop_profiles%ROWTYPE;
    v_fee        NUMERIC;
    v_rows       INTEGER;
    v_constraint TEXT;
BEGIN
    IF p_paid_from NOT IN ('wallet', 'profit') THEN
        RAISE EXCEPTION 'INVALID_SOURCE';
    END IF;

    -- Lock the shop row so concurrent activations serialise on it (F15).
    SELECT * INTO v_shop FROM shop_profiles WHERE owner_id = p_owner_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SHOP_NOT_FOUND';
    END IF;

    IF v_shop.approval_status <> 'approved' OR COALESCE(v_shop.is_active, false) = false THEN
        RAISE EXCEPTION 'SHOP_NOT_APPROVED';
    END IF;

    -- Idempotent: if a code was EVER assigned, treat the shop as already
    -- activated and charge nothing, even if ussd_active was later toggled off.
    IF v_shop.ussd_code IS NOT NULL THEN
        RETURN jsonb_build_object(
            'success',        true,
            'code',           v_shop.ussd_code,
            'already_active', true,
            'amount_paid',    0
        );
    END IF;

    -- Fee from admin config only. admin_settings.value is JSONB stored as a
    -- quoted string e.g. "50.00": strip the surrounding quotes before casting.
    SELECT COALESCE(NULLIF(trim(both '"' from value::text), '')::numeric, 50)
      INTO v_fee
      FROM admin_settings
     WHERE key = 'ussd_shop_activation_fee';
    IF v_fee IS NULL THEN
        v_fee := 50;
    END IF;
    IF v_fee < 0 THEN
        RAISE EXCEPTION 'INVALID_FEE';
    END IF;

    -- Atomic debit from the chosen balance (skipped when the fee is 0).
    IF v_fee > 0 THEN
        IF p_paid_from = 'wallet' THEN
            UPDATE wallets
               SET balance     = balance - v_fee,
                   total_spent = COALESCE(total_spent, 0) + v_fee,
                   updated_at  = now()
             WHERE user_id = p_owner_id AND balance >= v_fee;
        ELSE
            UPDATE shop_wallets
               SET balance    = balance - v_fee,
                   updated_at = now()
             WHERE owner_id = p_owner_id AND balance >= v_fee;
        END IF;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
            RAISE EXCEPTION 'INSUFFICIENT_BALANCE';
        END IF;

        -- History row in the same transaction (rolled back with the debit if the
        -- activation below fails, e.g. CODE_TAKEN).
        IF p_paid_from = 'wallet' THEN
            INSERT INTO wallet_transactions (wallet_id, user_id, type, amount, description, reference, source, status)
            SELECT id, p_owner_id, 'debit', v_fee, 'Shop USSD activation fee',
                   'USSDACT-' || v_shop.id::text, 'purchase', 'completed'
            FROM wallets WHERE user_id = p_owner_id;
        END IF;
    END IF;

    -- Activate. Scope the unique handler to the ussd_code constraint: any OTHER
    -- future unique violation must surface (not be retried, re-running the debit).
    BEGIN
        UPDATE shop_profiles
           SET ussd_code         = p_code,
               ussd_active       = true,
               ussd_activated_at = now(),
               updated_at        = now()
         WHERE id = v_shop.id;
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint ILIKE '%ussd_code%' THEN
            RAISE EXCEPTION 'CODE_TAKEN';
        ELSE
            RAISE;
        END IF;
    END;

    -- What was paid, kept for the admin's activation figures.
    INSERT INTO ussd_activations (shop_id, owner_id, fee, paid_from)
    VALUES (v_shop.id, p_owner_id, v_fee, p_paid_from)
    ON CONFLICT (shop_id) DO NOTHING;

    RETURN jsonb_build_object(
        'success',        true,
        'code',           p_code,
        'already_active', false,
        'amount_paid',    v_fee
    );
END;
$function$;

-- USSD sales per shop, for the admin Shops tab.
CREATE OR REPLACE FUNCTION public.admin_ussd_shop_sales()
 RETURNS TABLE(shop_id uuid, orders bigint, sales numeric, profit numeric, last_sale_at timestamptz)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT o.shop_id,
         count(*),
         COALESCE(sum(o.selling_price), 0),
         COALESCE(sum(o.profit), 0),
         max(o.created_at)
    FROM public.shop_orders o
   WHERE o.source = 'ussd'
     AND o.status NOT IN ('failed', 'refunded')
   GROUP BY o.shop_id;
$function$;

REVOKE ALL ON FUNCTION public.admin_ussd_shop_sales() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_ussd_shop_sales() TO service_role;

-- Menu visibility: which products are hidden from each kind of caller. Comma-separated product
-- names; nothing hidden by default.
INSERT INTO public.admin_settings (key, value)
VALUES ('ussd_hidden_products_normal', '""'::jsonb),
       ('ussd_hidden_products_shop',   '""'::jsonb)
ON CONFLICT (key) DO NOTHING;

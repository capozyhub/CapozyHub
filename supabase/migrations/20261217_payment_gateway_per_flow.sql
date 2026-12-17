-- The gateway is now chosen per payment flow. USSD is the first flow on the switch;
-- collection_gateway stays for the flows that move over later (wallet top-up, shop checkout).
alter table public.payment_settings
  add column if not exists ussd_gateway text not null default 'paystack'
  check (ussd_gateway in ('paystack', 'moolre'));

alter table public.payment_gateway_changes
  add column if not exists flow text not null default 'collection';

drop function if exists public.set_collection_gateway(text, uuid);

create or replace function public.set_payment_gateway(p_flow text, p_gateway text, p_admin uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare v_old text;
begin
  if p_gateway not in ('paystack', 'moolre') then
    raise exception 'invalid gateway';
  end if;
  if p_flow <> 'ussd' then
    raise exception 'invalid flow';
  end if;
  select ussd_gateway into v_old from public.payment_settings where id = true for update;
  if v_old = p_gateway then
    return v_old;
  end if;
  update public.payment_settings
     set ussd_gateway = p_gateway, updated_by = p_admin, updated_at = now()
   where id = true;
  insert into public.payment_gateway_changes (flow, from_gateway, to_gateway, changed_by)
  values (p_flow, v_old, p_gateway, p_admin);
  return v_old;
end;
$$;
revoke all on function public.set_payment_gateway(text, text, uuid) from public, anon, authenticated;
grant execute on function public.set_payment_gateway(text, text, uuid) to service_role;

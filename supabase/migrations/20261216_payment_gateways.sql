-- Which gateway receives customer MoMo payments, and which gateway each payment used.
create table if not exists public.payment_settings (
  id boolean primary key default true check (id),
  collection_gateway text not null default 'paystack' check (collection_gateway in ('paystack', 'moolre')),
  updated_by uuid references public.users(id),
  updated_at timestamptz not null default now()
);
insert into public.payment_settings (id) values (true) on conflict (id) do nothing;
alter table public.payment_settings enable row level security;

create table if not exists public.payment_gateway_refs (
  reference text primary key,
  gateway text not null check (gateway in ('paystack', 'moolre')),
  context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists payment_gateway_refs_created_idx on public.payment_gateway_refs (created_at);
alter table public.payment_gateway_refs enable row level security;

create table if not exists public.moolre_webhook_events (
  event_id text primary key,
  event text not null,
  reference text,
  received_at timestamptz not null default now()
);
alter table public.moolre_webhook_events enable row level security;

create table if not exists public.payment_gateway_changes (
  id bigserial primary key,
  from_gateway text not null,
  to_gateway text not null,
  changed_by uuid,
  changed_at timestamptz not null default now()
);
alter table public.payment_gateway_changes enable row level security;

-- Service role only: no policies on any table above, so anon/authenticated cannot read or write.
create or replace function public.set_collection_gateway(p_gateway text, p_admin uuid)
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
  select collection_gateway into v_old from public.payment_settings where id = true for update;
  if v_old = p_gateway then
    return v_old;
  end if;
  update public.payment_settings
     set collection_gateway = p_gateway, updated_by = p_admin, updated_at = now()
   where id = true;
  insert into public.payment_gateway_changes (from_gateway, to_gateway, changed_by)
  values (v_old, p_gateway, p_admin);
  return v_old;
end;
$$;
revoke all on function public.set_collection_gateway(text, uuid) from public, anon, authenticated;
grant execute on function public.set_collection_gateway(text, uuid) to service_role;

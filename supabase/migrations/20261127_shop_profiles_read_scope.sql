-- shop_profiles read scope (audit 2026-11-25, storefront section, Medium).
--
-- Before: one SELECT policy for every role, "approved and active, or owner, or admin",
-- and `authenticated` held table-wide SELECT. So any signed-in member could read every
-- approved shop's whole row: approval and pricing notes, fee overrides, withdrawal fees,
-- markups, setup progress.
--
-- After:
--   anon          approved + active shops only, still limited to the storefront
--                 columns it was already granted (unchanged).
--   authenticated its own shop, or every shop for admin / sub-admin.
--
-- Every storefront page and shop API route reads other people's shops with the service
-- role, so none of them depend on the removed branch. The one page that used a cookie
-- client (app/shop/[shopSlug]/results-checker/retrieve) moves to the service role in the
-- same commit. Every other policy that subqueries shop_profiles only looks at the
-- caller's own shop, so they keep working; the public branch of
-- shop_pricing_select_combined now matches nothing for a signed-in non-owner, and no
-- code reads shop_pricing that way.
--
-- Also drops table privileges the API never uses. INSERT and DELETE have no policy, so
-- RLS already refused them; TRUNCATE, TRIGGER and REFERENCES are not RLS-checked at all.

begin;

drop policy if exists shop_profiles_select_combined on public.shop_profiles;
drop policy if exists shop_profiles_select_public on public.shop_profiles;
drop policy if exists shop_profiles_select_owner_or_admin on public.shop_profiles;

create policy shop_profiles_select_public
    on public.shop_profiles
    for select
    to anon
    using (approval_status = 'approved' and is_active = true);

create policy shop_profiles_select_owner_or_admin
    on public.shop_profiles
    for select
    to authenticated
    using (
        owner_id = (select auth.uid())
        or exists (
            select 1
            from public.users
            where users.id = (select auth.uid())
              and users.role = any (array['admin'::text, 'sub-admin'::text])
        )
    );

revoke truncate, trigger, references on public.shop_profiles from anon, authenticated;
revoke insert, delete on public.shop_profiles from authenticated;

commit;

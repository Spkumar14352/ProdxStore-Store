-- ProdXStore: per-item fulfillment status for orders with add-ons. Additive, safe to run twice.
-- Run BEFORE deploying the pxs-checkout version that writes these columns (the current one ignores them).
--
-- Each item of an add-on order records whether its private download link was issued:
--   pending   -> not attempted yet (or the order isn't paid)
--   delivered -> a download link exists for this product
--   failed    -> the last attempt could not issue a link (file missing in storage, etc.); retried on the
--                next verify / webhook / admin resend, without touching items already delivered.
-- Orders without add-ons have no items and keep the old single-link behaviour.

alter table public.pxs_order_items
  add column if not exists fulfillment_status text not null default 'pending',
  add column if not exists fulfillment_error  text,
  add column if not exists fulfilled_at       timestamptz,
  add column if not exists delivery_attempts  integer not null default 0;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'pxs_order_items_fulfillment_check') then
    alter table public.pxs_order_items add constraint pxs_order_items_fulfillment_check
      check (fulfillment_status in ('pending', 'delivered', 'failed'));
  end if;
end $$;

-- Existing add-on orders: an item that already has its download link was delivered.
update public.pxs_order_items i
   set fulfillment_status = 'delivered', fulfilled_at = coalesce(i.fulfilled_at, d.created_at)
  from public.pxs_downloads d
 where d.order_id = i.order_id and d.product_id = i.product_id and i.fulfillment_status = 'pending';

-- Is a product's private file actually present? Supabase Storage files are checked in storage.objects;
-- R2 files (file_key) can't be checked from the database and count as ready when a key is set.
create or replace function public.pxs_file_ready(p_product_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(
    (select case when pf.storage = 'supabase'
                 then exists (select 1 from storage.objects so where so.bucket_id = pf.bucket and so.name = pf.object_path)
                 else false end
       from pxs_product_files pf where pf.product_id = p_product_id),
    (select p.file_key is not null from pxs_products p where p.id = p_product_id),
    false);
$$;
revoke all on function public.pxs_file_ready(uuid) from public, anon, authenticated;
grant execute on function public.pxs_file_ready(uuid) to service_role;

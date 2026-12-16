-- ProdXStore central checkout: The AI Business Automation Blueprint + separate TEST payments.
--
-- Additive only. Existing products, orders, transactions, downloads and storage objects are
-- not changed: every new column has a default that keeps today's behaviour
-- (live payments, sales enabled, phone required, R2 delivery via pxs_products.file_key).
-- Safe to run twice.

-- 1) Per-product switches (public, like the other pxs_products columns).
alter table public.pxs_products
  add column if not exists product_code   text unique,                    -- stable ID, e.g. prodx-ai-business-automation-blueprint
  add column if not exists sales_enabled  boolean not null default true,  -- false: live checkout refused (test checkout still possible)
  add column if not exists phone_required boolean not null default true,
  add column if not exists delivery_note  text,                           -- replaces the 7-day guarantee line in emails/pages when set
  add column if not exists download_page  text;                           -- path prefix for download links (default /d/)

-- 2) Payment environment on every order and transaction. Existing rows become 'live'.
alter table public.pxs_orders
  add column if not exists payment_env text not null default 'live';
alter table public.pxs_transactions
  add column if not exists payment_env text not null default 'live';
do $$ begin
  alter table public.pxs_orders add constraint pxs_orders_payment_env_check check (payment_env in ('live', 'test'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.pxs_transactions add constraint pxs_transactions_payment_env_check check (payment_env in ('live', 'test'));
exception when duplicate_object then null; end $$;

-- 3) Test orders never appear in HQ (admin.prodxstore.com reads these tables with an admin login).
--    Restrictive policies AND with the existing admin policies; the service role used by the
--    edge functions bypasses RLS, so checkout and delivery still see test rows.
drop policy if exists "pxs orders live only" on public.pxs_orders;
create policy "pxs orders live only" on public.pxs_orders as restrictive
  for select to authenticated using (payment_env = 'live');
drop policy if exists "pxs tx live only" on public.pxs_transactions;
create policy "pxs tx live only" on public.pxs_transactions as restrictive
  for select to authenticated using (payment_env = 'live');
drop policy if exists "pxs downloads live only" on public.pxs_downloads;
create policy "pxs downloads live only" on public.pxs_downloads as restrictive
  for select to authenticated using (
    exists (select 1 from public.pxs_orders o where o.id = order_id and o.payment_env = 'live'));

-- 4) Test invoices use their own series so the live PXS-INV- series has no gaps.
create sequence if not exists public.pxs_test_invoice_seq;
create or replace function public.pxs_tx_before_write()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  if new.status = 'success' and new.invoice_no is null then
    if new.payment_env = 'test' then
      new.invoice_no := 'PXS-TEST-INV-' || to_char(coalesce(new.paid_at, now()) at time zone 'Asia/Kolkata', 'YYYYMMDD')
                        || lpad(nextval('public.pxs_test_invoice_seq')::text, 4, '0');
    else
      new.invoice_no := 'PXS-INV-' || to_char(coalesce(new.paid_at, now()) at time zone 'Asia/Kolkata', 'YYYYMMDD')
                        || lpad(nextval('public.pxs_invoice_seq')::text, 4, '0');
    end if;
    if new.paid_at is null then new.paid_at := now(); end if;
  end if;
  return new;
end $$;

-- 5) Private file location per product, readable only by the service role (never public).
--    pxs_products is publicly readable, so a private storage path must not live there.
create table if not exists public.pxs_product_files (
  product_id  uuid primary key references public.pxs_products(id) on delete cascade,
  storage     text not null check (storage in ('supabase', 'r2')),
  bucket      text not null,
  object_path text not null,
  updated_at  timestamptz not null default now()
);
alter table public.pxs_product_files enable row level security;   -- no policies: service role only
revoke all on public.pxs_product_files from anon, authenticated;

-- 6) Download claim also returns files kept in Supabase Storage ("supabase:<bucket>/<path>").
--    Unchanged for R2 products (pxs_products.file_key).
create or replace function public.pxs_claim_download(p_token text)
returns table (result text, file_key text, product_name text, order_no text)
language plpgsql security definer set search_path = public as $$
declare d record;
begin
  select dl.*, o.status as order_status, o.order_no as o_no, p.name as p_name,
         coalesce(case when pf.storage = 'supabase' then 'supabase:' || pf.bucket || '/' || pf.object_path end, p.file_key) as p_key
    into d
    from pxs_downloads dl
    join pxs_orders o on o.id = dl.order_id
    left join pxs_products p on p.id = dl.product_id
    left join pxs_product_files pf on pf.product_id = dl.product_id
   where dl.token = p_token
   for update of dl;

  if not found then return query select 'not_found'::text, null::text, null::text, null::text; return; end if;
  if d.order_status <> 'paid'
     or exists (select 1 from pxs_transactions t where t.order_id = d.order_id and t.status = 'refunded') then
    return query select 'not_paid'::text, null::text, d.p_name, d.o_no; return;
  end if;
  if d.expires_at < now() then return query select 'expired'::text, null::text, d.p_name, d.o_no; return; end if;
  if d.download_count >= d.max_downloads then return query select 'limit'::text, null::text, d.p_name, d.o_no; return; end if;
  if d.p_key is null then return query select 'no_file'::text, null::text, d.p_name, d.o_no; return; end if;

  update pxs_downloads set download_count = download_count + 1, last_downloaded_at = now() where id = d.id;
  return query select 'ok'::text, d.p_key, d.p_name, d.o_no;
end $$;
revoke all on function public.pxs_claim_download(text) from public, anon, authenticated;
grant execute on function public.pxs_claim_download(text) to service_role;

-- 7) The Blueprint. Hidden from the store, live sales OFF until the owner approves.
insert into public.pxs_products
  (slug, product_code, name, tagline, description, price_paise, currency, gst_note, features,
   is_active, show_in_store, featured, coming_soon, sales_enabled, phone_required,
   category, billing_period, download_limit, download_days, download_page, delivery_note, cta_text)
values
  ('ai-business-automation-blueprint', 'prodx-ai-business-automation-blueprint',
   'The AI Business Automation Blueprint',
   'Practical AI workflows, reusable prompts and editable business resources for entrepreneurs and small businesses.',
   'Edition 1.0 by ProdX Digital. An 87-page premium eBook with 14 chapters, plus the implementation toolkit.',
   49900, 'INR', null,
   '["87-page premium eBook (14 chapters)", "50 AI prompts", "20 automation workflows", "10 AI agent configuration templates", "Nine bonus resources, including six Excel workbooks"]'::jsonb,
   true, false, false, false, false, false,
   'Business', 'one-time', 5, 7, '/blueprint/d/',
   'See the refund policy on the product website. Need help? Reply with your order number.',
   'Buy now')
on conflict (slug) do nothing;

insert into public.pxs_product_files (product_id, storage, bucket, object_path)
select id, 'supabase', 'pxd-products',
       'ai-business-automation-blueprint/v1.0/ProdX_Digital_AI_Business_Automation_Blueprint_v1.0.zip'
  from public.pxs_products where slug = 'ai-business-automation-blueprint'
on conflict (product_id) do nothing;

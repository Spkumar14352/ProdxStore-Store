-- Local stand-in for the live pxs_* schema (columns, constraints, triggers, policies as read from the project).
do $$ begin create role anon; create role authenticated; create role service_role bypassrls; exception when duplicate_object then null; end $$;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function public.is_admin(_user_id uuid) returns boolean language sql stable as $$ select _user_id is not null $$;
create sequence pxs_order_seq start 1001; create sequence pxs_invoice_seq;
create table pxs_products (id uuid primary key default gen_random_uuid(), slug text not null unique check (slug ~ '^[a-z0-9-]+$'), name text not null, tagline text, description text, price_paise integer not null check (price_paise>0), mrp_paise integer, deposit_paise integer, currency text not null default 'INR', gst_note text default 'incl. GST', offer_badge text, offer_ends_at timestamptz, features jsonb not null default '[]', thank_you_url text, is_active boolean not null default true, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), category text not null default 'Creator Tools', image text, gallery jsonb not null default '[]', badge text, featured boolean not null default false, display_order integer not null default 0, show_in_store boolean not null default true, coming_soon boolean not null default false, landing_url text, external_checkout_url text, pricing_url text, billing_period text not null default 'one-time', price_note text, cta_text text not null default 'Buy now', plans jsonb not null default '[]', whats_included jsonb not null default '[]', file_key text, download_limit integer not null default 5, download_days integer not null default 7);
create table pxs_orders (id uuid primary key default gen_random_uuid(), order_no text not null unique default ('PXS-' || nextval('pxs_order_seq')), product_id uuid, product_name text not null, customer_name text, email text, phone text, payment_plan text not null default 'full' check (payment_plan in ('full','deposit')), total_paise integer not null, paid_paise integer not null default 0, status text not null default 'pending' check (status in ('pending','partially_paid','paid','cancelled')), created_at timestamptz not null default now(), updated_at timestamptz not null default now(), email_status text, email_sent_at timestamptz, email_error text);
create table pxs_transactions (id uuid primary key default gen_random_uuid(), invoice_no text unique, order_id uuid, product_id uuid, product_name text, kind text not null default 'full' check (kind in ('full','deposit','balance','imported')), customer_name text, email text, phone text, amount_paise integer not null, currency text not null default 'INR', gateway text not null default 'Razorpay', razorpay_order_id text, razorpay_payment_id text unique, method text, status text not null default 'created' check (status in ('created','success','failed','refunded')), fee_paise integer, tax_paise integer, raw jsonb, paid_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table pxs_downloads (id uuid primary key default gen_random_uuid(), order_id uuid not null unique references pxs_orders(id) on delete cascade, product_id uuid references pxs_products(id), token text not null unique, max_downloads integer not null default 5, download_count integer not null default 0, expires_at timestamptz not null, last_downloaded_at timestamptz, created_at timestamptz not null default now());
-- existing trigger functions (verbatim from the project)
create or replace function public.pxs_tx_before_write() returns trigger language plpgsql set search_path to 'public' as $function$
begin
  new.updated_at := now();
  if new.status = 'success' and new.invoice_no is null then
    new.invoice_no := 'PXS-INV-' || to_char(coalesce(new.paid_at, now()) at time zone 'Asia/Kolkata', 'YYYYMMDD')
                      || lpad(nextval('public.pxs_invoice_seq')::text, 4, '0');
    if new.paid_at is null then new.paid_at := now(); end if;
  end if;
  return new;
end $function$;
create or replace function public.pxs_tx_after_write() returns trigger language plpgsql security definer set search_path to 'public' as $function$
declare v_paid integer; v_total integer;
begin
  if new.order_id is null then return new; end if;
  select coalesce(sum(amount_paise),0) into v_paid from pxs_transactions where order_id = new.order_id and status = 'success';
  select total_paise into v_total from pxs_orders where id = new.order_id;
  update pxs_orders set paid_paise = v_paid,
    status = case when v_paid >= v_total then 'paid' when v_paid > 0 then 'partially_paid' else status end, updated_at = now()
  where id = new.order_id;
  return new;
end $function$;
create trigger pxs_tx_before_write before insert or update on pxs_transactions for each row execute function pxs_tx_before_write();
create trigger pxs_tx_after_write after insert or update on pxs_transactions for each row execute function pxs_tx_after_write();
alter table pxs_products enable row level security; alter table pxs_orders enable row level security;
alter table pxs_transactions enable row level security; alter table pxs_downloads enable row level security;
create policy "pxs products public read" on pxs_products for select using (is_active = true);
create policy "pxs orders admin read" on pxs_orders for select to authenticated using (is_admin(auth.uid()));
create policy "pxs tx admin read" on pxs_transactions for select to authenticated using (is_admin(auth.uid()));
create policy "pxs downloads admin read" on pxs_downloads for select to authenticated using (is_admin(auth.uid()));
grant usage on schema public to anon, authenticated, service_role;
grant select on all tables in schema public to anon, authenticated; grant all on all tables in schema public to service_role;
alter default privileges in schema public grant select on tables to anon, authenticated;
alter default privileges in schema public grant all on tables to service_role;
grant usage on all sequences in schema public to service_role;
-- a live product with an existing paid order (like today's data)
insert into pxs_products (id, slug, name, price_paise, file_key) values ('11111111-1111-1111-1111-111111111111','mega-ai-prompt-vault','Mega AI Prompt Vault',39900,'vault/vault.zip');
insert into pxs_orders (id, product_id, product_name, email, total_paise) values ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111','Mega AI Prompt Vault','a@example.com',39900);
insert into pxs_transactions (order_id, product_id, amount_paise, razorpay_order_id, razorpay_payment_id, status) values ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111',39900,'order_LIVE1','pay_LIVE1','success');
insert into pxs_downloads (order_id, product_id, token, expires_at) values ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111','vaulttoken', now() + interval '7 days');
-- Supabase Storage stand-in (only what pxs_offer_quote reads: which private objects exist)
create schema if not exists storage;
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text not null, name text not null, unique (bucket_id, name));

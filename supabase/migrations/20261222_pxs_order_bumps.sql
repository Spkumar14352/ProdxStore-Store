-- ProdXStore order bumps (v1.0): optional add-on products bought with a main product in one payment.
--
-- Part 1 of 2. Additive only, safe to run twice. Run BEFORE deploying the pxs-checkout version that
-- uses it. Part 2 (20261222b_pxs_downloads_per_item.sql) runs AFTER that deploy.
--
-- Nothing here changes existing products, prices, orders, transactions, downloads or storage objects.
-- Orders without an add-on keep the exact old path (no order items are written for them).
-- The Template Kit offer is OFF for live payments (live_enabled = false) until the owner approves.

-- 1) Offers: which add-on can be added to which main product, at what server-side price.
--    Service role only (the checkout reads it through pxs_offer_quote).
create table if not exists public.pxs_offers (
  id                 uuid primary key default gen_random_uuid(),
  code               text not null unique,
  parent_product_id  uuid not null references public.pxs_products(id) on delete cascade,
  offer_product_id   uuid not null references public.pxs_products(id) on delete restrict,
  price_paise        integer not null check (price_paise > 0),
  live_enabled       boolean not null default false,   -- real payments: owner approval only
  test_enabled       boolean not null default false,   -- Razorpay TEST payments
  title              text not null,
  description        text,
  display_order      integer not null default 0,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint pxs_offers_not_self check (parent_product_id <> offer_product_id),
  constraint pxs_offers_pair unique (parent_product_id, offer_product_id)
);
alter table public.pxs_offers enable row level security;
revoke all on public.pxs_offers from anon, authenticated;
drop policy if exists "pxs offers admin read" on public.pxs_offers;
create policy "pxs offers admin read" on public.pxs_offers for select to authenticated using (public.is_admin(auth.uid()));
grant select on public.pxs_offers to authenticated;

-- 2) Order items: immutable price snapshot of every product in an order that used an add-on.
create table if not exists public.pxs_order_items (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references public.pxs_orders(id) on delete cascade,
  product_id    uuid not null references public.pxs_products(id),
  offer_id      uuid references public.pxs_offers(id),
  kind          text not null check (kind in ('main', 'bump')),
  product_name  text not null,
  price_paise   integer not null check (price_paise > 0),
  status        text not null default 'active' check (status in ('active', 'refunded')),
  refunded_at   timestamptz,
  created_at    timestamptz not null default now(),
  constraint pxs_order_items_one_per_product unique (order_id, product_id)
);
create index if not exists pxs_order_items_order on public.pxs_order_items (order_id);
alter table public.pxs_order_items enable row level security;
revoke all on public.pxs_order_items from anon;
drop policy if exists "pxs order items admin read" on public.pxs_order_items;
create policy "pxs order items admin read" on public.pxs_order_items for select to authenticated using (public.is_admin(auth.uid()));
drop policy if exists "pxs order items live only" on public.pxs_order_items;
create policy "pxs order items live only" on public.pxs_order_items as restrictive for select to authenticated using (
  exists (select 1 from public.pxs_orders o where o.id = order_id and o.payment_env = 'live'));
-- Price and product are fixed once written; only the refund status may change.
create or replace function public.pxs_order_items_guard() returns trigger language plpgsql set search_path = public as $$
begin
  if new.order_id <> old.order_id or new.product_id <> old.product_id or new.price_paise <> old.price_paise
     or new.kind <> old.kind or new.offer_id is distinct from old.offer_id then
    raise exception 'pxs_order_items: price snapshot is immutable';
  end if;
  return new;
end $$;
drop trigger if exists pxs_order_items_guard on public.pxs_order_items;
create trigger pxs_order_items_guard before update on public.pxs_order_items for each row execute function public.pxs_order_items_guard();

-- 3) Refund log (one row per Razorpay refund, so webhook retries are idempotent).
create table if not exists public.pxs_refunds (
  id                  uuid primary key default gen_random_uuid(),
  razorpay_refund_id  text not null unique,
  razorpay_payment_id text not null,
  order_id            uuid references public.pxs_orders(id) on delete set null,
  amount_paise        integer not null,
  outcome             text not null check (outcome in ('full', 'item', 'review')),  -- review: no access removed automatically
  item_id             uuid references public.pxs_order_items(id),
  payment_env         text not null default 'live' check (payment_env in ('live', 'test')),
  created_at          timestamptz not null default now()
);
alter table public.pxs_refunds enable row level security;
revoke all on public.pxs_refunds from anon;
drop policy if exists "pxs refunds admin read" on public.pxs_refunds;
create policy "pxs refunds admin read" on public.pxs_refunds for select to authenticated using (public.is_admin(auth.uid()));
drop policy if exists "pxs refunds live only" on public.pxs_refunds;
create policy "pxs refunds live only" on public.pxs_refunds as restrictive for select to authenticated using (payment_env = 'live');

-- 4) One download link per product of an order. The old unique(order_id) stays until part 2,
--    because the currently deployed function still relies on it.
create unique index if not exists pxs_downloads_order_product on public.pxs_downloads (order_id, product_id);

-- 5) Add-ons that can be offered right now for a main product, in one environment:
--    offer switched on for that environment, add-on product active, private file mapped AND present in storage.
create or replace function public.pxs_offer_quote(p_parent_slug text, p_env text)
returns table (offer_id uuid, code text, title text, description text, price_paise integer, product_id uuid, product_name text)
language sql stable security definer set search_path = public as $$
  select o.id, o.code, o.title, o.description, o.price_paise, p.id, p.name
    from pxs_offers o
    join pxs_products parent on parent.id = o.parent_product_id and parent.slug = p_parent_slug and parent.is_active
    join pxs_products p on p.id = o.offer_product_id and p.is_active and p.currency = 'INR'
    join pxs_product_files pf on pf.product_id = p.id and pf.storage = 'supabase'
   where case p_env when 'live' then o.live_enabled when 'test' then o.test_enabled else false end
     and exists (select 1 from storage.objects so where so.bucket_id = pf.bucket and so.name = pf.object_path)
   order by o.display_order, o.code;
$$;
revoke all on function public.pxs_offer_quote(text, text) from public, anon, authenticated;
grant execute on function public.pxs_offer_quote(text, text) to service_role;

-- 6) Create an order with add-ons atomically: order + item snapshots in one transaction.
--    Prices come only from pxs_products / pxs_offers. Unknown, duplicate or unavailable offers are refused.
create or replace function public.pxs_create_order_with_offers(
  p_slug text, p_env text, p_customer_name text, p_email text, p_phone text, p_order_no text, p_offer_ids uuid[])
returns setof public.pxs_orders
language plpgsql security definer set search_path = public as $$
declare v_main pxs_products; v_total integer; v_names text; v_order pxs_orders; v_n integer;
begin
  if p_env not in ('live', 'test') then raise exception 'PXS_BAD_ENV'; end if;
  if p_offer_ids is null or cardinality(p_offer_ids) = 0 then raise exception 'PXS_NO_OFFERS'; end if;
  if cardinality(p_offer_ids) <> (select count(distinct x) from unnest(p_offer_ids) x) then raise exception 'PXS_OFFER_DUPLICATE'; end if;
  select * into v_main from pxs_products where slug = p_slug and is_active for share;
  if not found then raise exception 'PXS_PRODUCT_NOT_FOUND'; end if;

  select count(*), v_main.price_paise + coalesce(sum(q.price_paise), 0),
         v_main.name || ' + ' || string_agg(q.product_name, ' + ' order by q.product_name)
    into v_n, v_total, v_names
    from pxs_offer_quote(p_slug, p_env) q where q.offer_id = any(p_offer_ids) and q.product_id <> v_main.id;
  if v_n <> cardinality(p_offer_ids) then raise exception 'PXS_OFFER_UNAVAILABLE'; end if;

  insert into pxs_orders (product_id, product_name, customer_name, email, phone, payment_plan, total_paise, payment_env, order_no)
  values (v_main.id, left(v_names, 300), p_customer_name, p_email, nullif(p_phone, ''), 'full', v_total, p_env,
          coalesce(p_order_no, 'PXS-' || nextval('pxs_order_seq')))
  returning * into v_order;

  insert into pxs_order_items (order_id, product_id, offer_id, kind, product_name, price_paise)
  values (v_order.id, v_main.id, null, 'main', v_main.name, v_main.price_paise);
  insert into pxs_order_items (order_id, product_id, offer_id, kind, product_name, price_paise)
  select v_order.id, q.product_id, q.offer_id, 'bump', q.product_name, q.price_paise
    from pxs_offer_quote(p_slug, p_env) q where q.offer_id = any(p_offer_ids);

  return next v_order;
end $$;
revoke all on function public.pxs_create_order_with_offers(text, text, text, text, text, text, uuid[]) from public, anon, authenticated;
grant execute on function public.pxs_create_order_with_offers(text, text, text, text, text, text, uuid[]) to service_role;

-- 7) Download claim: per item. A product whose order item was refunded is refused; a fully refunded
--    payment still refuses every product of the order (unchanged for existing orders).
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
     or exists (select 1 from pxs_transactions t where t.order_id = d.order_id and t.status = 'refunded')
     or exists (select 1 from pxs_order_items i where i.order_id = d.order_id and i.product_id = d.product_id and i.status = 'refunded') then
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

-- 8) Apply one Razorpay refund to an order that has add-on items (idempotent per refund id).
--    - total refunded >= amount paid           -> full: payment marked refunded, every item refunded
--    - refund equals one active add-on's price -> item: only that add-on is refunded
--    - anything else                           -> review: recorded, no access removed automatically
create or replace function public.pxs_apply_item_refund(p_refund_id text, p_payment_id text, p_amount integer, p_env text)
returns text language plpgsql security definer set search_path = public as $$
declare t record; v_total_refunded integer; v_item uuid; v_outcome text; v_existing text;
begin
  select outcome into v_existing from pxs_refunds where razorpay_refund_id = p_refund_id;
  if found then return v_existing; end if;
  select * into t from pxs_transactions where razorpay_payment_id = p_payment_id and payment_env = p_env for update;
  if not found then return 'no_payment'; end if;

  select coalesce(sum(amount_paise), 0) + p_amount into v_total_refunded from pxs_refunds where razorpay_payment_id = p_payment_id;
  if v_total_refunded >= t.amount_paise then
    v_outcome := 'full';
  else
    select i.id into v_item from pxs_order_items i
     where i.order_id = t.order_id and i.kind = 'bump' and i.status = 'active' and i.price_paise = p_amount
     order by i.created_at limit 1;
    v_outcome := case when v_item is null then 'review' else 'item' end;
  end if;

  insert into pxs_refunds (razorpay_refund_id, razorpay_payment_id, order_id, amount_paise, outcome, item_id, payment_env)
  values (p_refund_id, p_payment_id, t.order_id, p_amount, v_outcome, v_item, p_env);

  if v_outcome = 'full' then
    update pxs_transactions set status = 'refunded' where id = t.id;
    update pxs_order_items set status = 'refunded', refunded_at = now() where order_id = t.order_id and status = 'active';
  elsif v_outcome = 'item' then
    update pxs_order_items set status = 'refunded', refunded_at = now() where id = v_item;
  end if;
  return v_outcome;
end $$;
revoke all on function public.pxs_apply_item_refund(text, text, integer, text) from public, anon, authenticated;
grant execute on function public.pxs_apply_item_refund(text, text, integer, text) to service_role;

-- 9) The Template Kit product (not sold on its own: hidden from the store, live sales off)
--    and its private file location. The offer is available for TEST payments only.
insert into public.pxs_products
  (slug, product_code, name, tagline, description, price_paise, currency, gst_note, features,
   is_active, show_in_store, featured, coming_soon, sales_enabled, phone_required,
   category, billing_period, download_limit, download_days, download_page, delivery_note, cta_text)
values
  ('business-communication-template-kit', 'prodx-business-communication-template-kit',
   'Business Communication Template Kit',
   '60 editable drafts for sales emails, WhatsApp replies, customer support, payment reminders and onboarding.',
   'Edition 1.0 by ProdX Digital. Includes PDF, Word and copy-ready text, plus a CSV index.',
   19900, 'INR', null,
   '["60 editable communication drafts", "14-page PDF", "Editable Word (DOCX) file", "Copy-ready text file", "CSV template index"]'::jsonb,
   true, false, false, false, false, false,
   'Business', 'one-time', 5, 7, '/blueprint/d/',
   'See the refund policy on the product website.',
   'Buy now')
on conflict (slug) do nothing;

insert into public.pxs_product_files (product_id, storage, bucket, object_path)
select id, 'supabase', 'pxd-products',
       'business-communication-template-kit/V 1.0/ProdX_Digital_Business_Communication_Template_Kit_v1.0.zip'
  from public.pxs_products where slug = 'business-communication-template-kit'
on conflict (product_id) do nothing;

insert into public.pxs_offers (code, parent_product_id, offer_product_id, price_paise, live_enabled, test_enabled, title, description)
select 'blueprint-template-kit-bump', parent.id, kit.id, 19900, false, true,
       'Add the Business Communication Template Kit for ₹199',
       '60 editable drafts for sales emails, WhatsApp replies, customer support, payment reminders and onboarding. Includes PDF, Word and copy-ready text.'
  from public.pxs_products parent, public.pxs_products kit
 where parent.slug = 'ai-business-automation-blueprint' and kit.slug = 'business-communication-template-kit'
on conflict (code) do nothing;

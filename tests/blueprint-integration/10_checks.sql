\set ON_ERROR_STOP 1
create or replace function pg_temp.check(ok boolean, label text) returns void language plpgsql as $$
begin if not ok then raise exception 'FAIL: %', label; end if; raise notice 'PASS: %', label; end $$;

-- existing data unchanged
select pg_temp.check((select payment_env from pxs_orders where id='22222222-2222-2222-2222-222222222222')='live', 'existing order became live');
select pg_temp.check((select invoice_no like 'PXS-INV-%' from pxs_transactions where razorpay_payment_id='pay_LIVE1'), 'existing invoice untouched');
select pg_temp.check((select sales_enabled and phone_required from pxs_products where slug='mega-ai-prompt-vault'), 'existing product keeps sales + phone');
-- blueprint row
select pg_temp.check((select price_paise=49900 and currency='INR' and not sales_enabled and not show_in_store and is_active and not phone_required and gst_note is null and product_code='prodx-ai-business-automation-blueprint' from pxs_products where slug='ai-business-automation-blueprint'), 'blueprint product row');
select pg_temp.check((select count(*)=1 from pxs_product_files), 'blueprint private file row');

-- test order: own invoice series, live sequence untouched
select last_value as live_seq_before from pxs_invoice_seq \gset
insert into pxs_orders (id, order_no, product_id, product_name, email, total_paise, payment_env)
  select '33333333-3333-3333-3333-333333333333','PXS-TEST-A1', id, name, 't@example.com', 49900, 'test' from pxs_products where slug='ai-business-automation-blueprint';
insert into pxs_transactions (order_id, product_id, amount_paise, razorpay_order_id, payment_env)
  select '33333333-3333-3333-3333-333333333333', product_id, 49900, 'order_TEST1', 'test' from pxs_orders where id='33333333-3333-3333-3333-333333333333';
update pxs_transactions set status='success', razorpay_payment_id='pay_TEST1' where razorpay_order_id='order_TEST1';
select pg_temp.check((select invoice_no like 'PXS-TEST-INV-%' from pxs_transactions where razorpay_order_id='order_TEST1'), 'test invoice series');
select pg_temp.check((select last_value from pxs_invoice_seq) = :live_seq_before, 'live invoice sequence not used by test');
select pg_temp.check((select status='paid' and paid_paise=49900 from pxs_orders where id='33333333-3333-3333-3333-333333333333'), 'test order marked paid by existing trigger');
insert into pxs_downloads (order_id, product_id, token, expires_at) select id, product_id, 'bptoken', now() + interval '7 days' from pxs_orders where id='33333333-3333-3333-3333-333333333333';

-- HQ (authenticated admin) sees live rows only
set role authenticated; select set_config('test.uid','99999999-9999-9999-9999-999999999999', false);
select pg_temp.check((select count(*) from pxs_orders)=1 and (select count(*) from pxs_transactions)=1 and (select count(*) from pxs_downloads)=1, 'HQ admin sees live rows only');
reset role;
-- private file table is not readable by anon/authenticated
do $$ begin
  set local role anon; perform 1 from pxs_product_files; raise exception 'FAIL: anon read pxs_product_files';
exception when insufficient_privilege then raise notice 'PASS: anon cannot read pxs_product_files'; end $$;
do $$ begin
  set local role authenticated; perform 1 from pxs_product_files; raise exception 'FAIL: authenticated read pxs_product_files';
exception when insufficient_privilege then raise notice 'PASS: authenticated cannot read pxs_product_files'; end $$;
do $$ begin
  set local role anon; perform pxs_claim_download('bptoken'); raise exception 'FAIL: anon can claim';
exception when insufficient_privilege then raise notice 'PASS: anon cannot call pxs_claim_download'; end $$;

-- claim: product-bound keys
select pg_temp.check((select result='ok' and file_key='supabase:pxd-products/ai-business-automation-blueprint/v1.0/ProdX_Digital_AI_Business_Automation_Blueprint_v1.0.zip' from pxs_claim_download('bptoken')), 'blueprint token -> blueprint ZIP');
select pg_temp.check((select result='ok' and file_key='vault/vault.zip' from pxs_claim_download('vaulttoken')), 'other product token -> its own file only (R2 path unchanged)');
select pg_temp.check((select result='not_found' from pxs_claim_download('nope')), 'unknown token rejected');
-- full refund revokes
update pxs_transactions set status='refunded' where razorpay_order_id='order_TEST1';
select pg_temp.check((select result='not_paid' and file_key is null from pxs_claim_download('bptoken')), 'refund revokes download');

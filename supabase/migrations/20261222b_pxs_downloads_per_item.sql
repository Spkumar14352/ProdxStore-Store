-- ProdXStore order bumps, part 2 of 2. Run AFTER the pxs-checkout version that writes downloads
-- with on_conflict (order_id, product_id) is deployed. Before that, the old function still needs
-- unique(order_id).
--
-- Allows one download link per product of an order. Existing links are not changed; every existing
-- row already has a product_id, and pxs_downloads_order_product (part 1) keeps one link per product.
alter table public.pxs_downloads drop constraint if exists pxs_downloads_order_id_key;
create index if not exists pxs_downloads_order on public.pxs_downloads (order_id);

-- Rollback (only while no order has more than one download row):
--   alter table public.pxs_downloads add constraint pxs_downloads_order_id_key unique (order_id);

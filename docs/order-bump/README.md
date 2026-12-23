# Order bump v1.0: Business Communication Template Kit

An optional add-on on the AI Business Automation Blueprint checkout (pay.prodxstore.com):

- **Add the Business Communication Template Kit for ₹199**
- The box starts unticked. Without the Kit the order is ₹499, with it ₹698.
- Both products are paid in one Razorpay payment.
- The offer is **ON for TEST payments only**. `live_enabled = false` until the owner approves.

## What changes

| Area | Change |
|---|---|
| Database (`20261222_pxs_order_bumps.sql`) | New tables `pxs_offers`, `pxs_order_items` (price snapshot per product, immutable) and `pxs_refunds`. New functions `pxs_offer_quote`, `pxs_create_order_with_offers` (order + items in one transaction) and `pxs_apply_item_refund`. `pxs_claim_download` now also refuses a refunded item. Adds the Kit product (hidden, not sold on its own), its private file mapping and the offer row. |
| Database (`20261222b_pxs_downloads_per_item.sql`) | Drops `unique(order_id)` on `pxs_downloads`, so an order can have one link per product. A unique `(order_id, product_id)` index replaces it. |
| `pxs-checkout` | New `offers` action. `create` accepts `offers` plus `expected_total_paise`, and the server prices everything. `deliver` issues one link per item. The email and success page label each link. |
| `pxs-razorpay-webhook` | Refund rules per item, only for orders that contain an add-on. Every other order is unchanged. |
| `pay/blueprint.html` | The add-on box, a live order summary, and a re-confirm step if the price changed. |

**Unchanged:**
- orders without an add-on (same code path, no item rows);
- other products;
- the live Blueprint price and availability;
- the Razorpay signature, amount, capture and currency checks;
- the separation between test and live payments;
- existing download links.

## Data model

```
pxs_products ─┬─< pxs_offers (parent_product_id, offer_product_id, price_paise, live_enabled, test_enabled)
              │
pxs_orders ───┼─< pxs_order_items (product_id, offer_id, kind main|bump, price_paise, status active|refunded)
   │          │
   ├─< pxs_transactions (one Razorpay payment for the whole order) ─< pxs_refunds (razorpay_refund_id, outcome full|item|review)
   └─< pxs_downloads (one per order + product; unique (order_id, product_id))
pxs_product_files (private bucket/path per product; service role only)
```

## Refund rules (owner decision: same refund policy as the Blueprint)

These rules apply to orders with an add-on:

| Refund | Result |
|---|---|
| Equal to the add-on price (₹199) | Only the Kit link stops working; the Blueprint keeps working |
| Total refunded reaches the amount paid (₹698) | Payment marked refunded and both links stop working |
| Any other partial amount | Recorded as `review`, nothing removed automatically; the owner decides |

Every refund is recorded once, by its Razorpay refund ID, so webhook retries are safe. History is kept: items are marked `refunded`, nothing is deleted.

## Deployment order (each step must finish before the next)

1. Apply `20261222_pxs_order_bumps.sql`. It is additive, and the old function keeps working with it.
2. Deploy `pxs-checkout` and `pxs-razorpay-webhook` from this branch.
3. Apply `20261222b_pxs_downloads_per_item.sql` straight away. Until it runs, only the second link of a test add-on order fails.
4. Owner uploads the Kit ZIP (next section). The offer only shows once the file exists in storage.
5. Deploy `pay/blueprint.html` to a **preview** of `prodxstore-pay` and run the test-mode purchases there.

## Owner: upload the Kit ZIP

1. Open Supabase → project `xjqbhktzhhivbpgnqwgm` → Storage → bucket `pxd-products`. It is private, the same bucket as the Blueprint ZIP.
2. Create the folder `business-communication-template-kit`, and inside it the folder `V 1.0` (the folder name used on 22 Dec 2026; the file mapping points there).
3. Upload `ProdX_Digital_Business_Communication_Template_Kit_v1.0.zip` without renaming it.
4. Check: size 182623 bytes, SHA-256 `1b29fd70bf4b9a7b2403150036f7b0c85420ac12aadafaa34e061052a30ee091`.

Never put the ZIP in GitHub or in a public bucket.

## Turning it on for real payments (owner approval only)

```sql
update pxs_offers set live_enabled = true where code = 'blueprint-template-kit-bump';
```

The `pay/blueprint.html` change must also be deployed to production `pay.prodxstore.com`.

## Rollback / disable

- **Hide the add-on at once (no deploy):**
  `update pxs_offers set live_enabled = false, test_enabled = false where code = 'blueprint-template-kit-bump';`
  The checkout then shows no add-on, and the ₹499 checkout keeps working.
- **Page:** redeploy the previous `pay/blueprint.html`. With no offers returned, the new page behaves like the old one anyway.
- **Functions:** redeploy the previous `pxs-checkout` and `pxs-razorpay-webhook`. Do this only while no order has two download links; otherwise keep the new functions and just disable the offer.
- **Tables:** leave them in place. They are additive, and keeping them preserves order history.

## Tests

`tests/blueprint-integration/harness.ts` runs the real edge-function code against a local Postgres. Razorpay, Storage and Gmail are simulated. Result: 102 passed, 0 failed (`function-results.txt`):

- the 55 existing checks;
- 47 add-on checks: missing file, tampered or stale prices, unknown, duplicate or disabled offers, ₹698 order with item snapshots, two labelled links, per-product tokens, duplicate webhooks and verify calls, base-only ₹499 path, failed payment, ₹199 / full / odd-amount refunds, live offer off, Kit not sellable alone, and RLS.

`checkout-ui.mjs` covers the checkout page in Chromium (desktop and 375 px mobile) against a mocked API. Result: 12 passed (`checkout-ui-results.txt`):

- unticked by default;
- keyboard toggle;
- aria-live total;
- only the offer ID and shown price are sent;
- stale price is re-confirmed;
- no add-on when the offer is off.

These are local, simulated runs. The real Razorpay TEST purchases are listed separately in the PR.

## Checkout enhancements (23 Dec): mockups, reliability, per-item delivery

**What changed**
- Pay page: real product mockups served from `pay/assets/` (Blueprint bundle 960/480 webp, Kit 192 webp), with CSS fallbacks if an image fails. Prices come from the backend quote. The add-on is unticked by default and locked while the payment window is open. The success page shows one card per product, each with its own Download button; items not yet delivered are shown as *Being prepared*, with *Check again*.
- Backend (`pxs-checkout`): `offers` returns `base_paise` and `sales_open`. `create` refuses a stale base price with 409 `price_changed` (the add-on check is unchanged); the server still prices everything. Delivery runs per item: a missing file marks only that item failed (`pxs_order_items.fulfillment_status`), keeps links already issued, and retries on the next verify or webhook. Email status is `partial` until every item is delivered and is never reported complete early. When the last item arrives, one complete email goes out. Admin resend returns 409 while an item is not delivered.
- Migration `20261223_pxs_item_fulfillment.sql` (additive): delivery columns on `pxs_order_items`, a backfill from existing download rows, and `pxs_file_ready()` (service role only).

**Deploy order (owner approval required for each production step)**
1. Apply migration `20261223_pxs_item_fulfillment.sql` (additive; existing orders, files and links untouched).
2. Deploy `pxs-checkout` from this branch.
3. Deploy the pay page (`pay/blueprint.html`, `pay/vercel.json`, `pay/assets/*`) to production.
The new pay page also works with the current backend, so step 3 can go first if needed. The webhook is unchanged.

**Rollback**
- Pay page: promote the previous production deployment `dpl_98qdmhye5gVstQM2Rhtx2tPiFq9E` in Vercel.
- `pxs-checkout`: redeploy v17 (main). The migration's columns can stay; v17 ignores them.
- Hide the add-on everywhere: `update pxs_offers set live_enabled = false where code = 'blueprint-template-kit-bump';`

**Tests**
`deno run -A tests/blueprint-integration/harness.ts`: 117 passed. `node tests/blueprint-integration/checkout-ui.mjs`: 22 passed. Screenshots are in `docs/checkout-premium/`.

**Blueprint images on the pay page.** `pay/assets/blueprint-bundle-v1*.webp` are the optimised files. When the pay project is deployed without them (deploys made through the Vercel API upload only the small Kit thumbnail), `pay/vercel.json` rewrites those two paths to the same artwork, served by the Blueprint site's image optimiser (`/_next/image?url=/product/hero-bundle.webp`). Vercel serves real files before rewrites, so a deploy that includes the files uses them. The page falls back to the CSS cover if neither loads.

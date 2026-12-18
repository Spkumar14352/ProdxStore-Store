# Blueprint on the central checkout: setup and testing

Never paste a secret into chat, a commit or a page. Enter secrets only in the Supabase, Razorpay and Vercel dashboards.

## 1. Apply the database migration (additive)

Supabase → project `xjqbhktzhhivbpgnqwgm` → SQL Editor → paste
`supabase/migrations/20261209_pxs_blueprint_test_env.sql` → Run. It is safe to run twice.

It adds columns with defaults that keep today's behaviour. It also adds the test invoice series, hides test
rows from HQ, adds the private `pxs_product_files` table, extends `pxs_claim_download` to read Supabase
Storage files, and inserts the Blueprint (hidden, live sales off). No existing row, order or storage object
is changed or deleted.

## 2. Deploy the two edge functions

```bash
supabase functions deploy pxs-checkout --project-ref xjqbhktzhhivbpgnqwgm --no-verify-jwt
supabase functions deploy pxs-razorpay-webhook --project-ref xjqbhktzhhivbpgnqwgm --no-verify-jwt
```
(Both were already deployed with JWT verification off; keep it that way.)

## 3. Edge function secrets (Supabase → Edge Functions → Secrets)

Keep the existing live secrets as they are (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`,
`RAZORPAY_WEBHOOK_SECRET`, R2). Add:

| Name | Value |
|---|---|
| `RAZORPAY_TEST_KEY_ID` | Razorpay **Test Mode** key id (`rzp_test_…`). The same test keys you put in the Blueprint Vercel project. |
| `RAZORPAY_TEST_KEY_SECRET` | its secret |
| `RAZORPAY_TEST_WEBHOOK_SECRET` | the secret you type in step 4 |
| `PXS_TEST_ACCESS_KEY` | 32+ random characters (`openssl rand -hex 24`). Only people with this can start a test payment. |

Order emails are sent through Gmail from prodxstoresupport@gmail.com: add `GMAIL_CLIENT_ID`,
`GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN` as described in [docs/email/GMAIL-SETUP.md](../email/GMAIL-SETUP.md).
`RESEND_API_KEY` is no longer used.

## 4. Razorpay webhooks (one URL, two modes)

URL for both modes: `https://xjqbhktzhhivbpgnqwgm.supabase.co/functions/v1/pxs-razorpay-webhook`

- **Live Mode** (already set up, leave it): live secret = `RAZORPAY_WEBHOOK_SECRET`.
- **Test Mode** → Webhooks → Add: the same URL; secret = `RAZORPAY_TEST_WEBHOOK_SECRET`; events
  `payment.captured`, `payment.failed`, `refund.processed`.

Supabase function URLs aren't behind Vercel protection, so no bypass token is needed.
Remove any old Test Mode webhook that points to the Blueprint site (`…vercel.app/api/webhooks/razorpay`).

## 5. Deploy the checkout page

Deploy `pay/` to the Vercel project `prodxstore-pay` as before (`cd pay && vercel --prod`). Only
`blueprint.html` is new and `vercel.json` gains two routes. `index.html` is unchanged, so other products are
unaffected.

## 6. Run a sandbox purchase

1. Open `https://pay.prodxstore.com/checkout/ai-business-automation-blueprint#test=<PXS_TEST_ACCESS_KEY>`.
   You should see "TEST MODE · Razorpay sandbox". Without the key, the page shows "Not on sale yet".
2. Pay with a Razorpay test card, or test UPI `success@razorpay`. Expect: success page with a download button,
   a `[TEST ORDER]` email, and the ZIP downloading.
3. Also try `failure@razorpay` (failed), closing the payment window (cancelled), and a full refund from the
   Razorpay test dashboard. After the refund the download link must say the order was refunded.
4. Check in SQL that the order has `payment_env = 'test'` and a `PXS-TEST-INV-` invoice, and that HQ does not
   show it.

## 7. Clean up the old Blueprint payment settings

The Blueprint site no longer takes payments. In the Vercel project `ai-business-automation-blueprint`, the
`RAZORPAY_*`, `CHECKOUT_TEST_MODE`, `DOWNLOAD_TOKEN_SECRET`, `PRODUCT_ZIP_PATH` and `SUPABASE_*` variables are no
longer used and can be removed once the test keys are copied into Supabase (step 3).

## Going live (owner approval only)

`update pxs_products set sales_enabled = true where slug = 'ai-business-automation-blueprint';`
This turns on live sales with the existing live keys. The Blueprint site's buttons switch to "Buy Now — ₹499"
on their own.

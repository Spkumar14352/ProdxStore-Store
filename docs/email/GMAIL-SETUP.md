# Customer email through Gmail (prodxstoresupport@gmail.com)

All application-generated customer email (order confirmation with the private download link,
the admin "resend" email, and the owner's email check) is sent by the `pxs-checkout` Edge
Function through the **Gmail API**, as `ProdXStore <prodxstoresupport@gmail.com>`, with
Reply-To `prodxstoresupport@gmail.com`. Resend is no longer used, and there is no fallback
sender: if Gmail isn't set up or refuses a message, the order records the failure and the
customer still has their download link on the confirmation page.

Code: `supabase/functions/_shared/gmail.ts` (service), used by `supabase/functions/pxs-checkout/index.ts`.

## What the owner needs to create (once)

You need three values, all stored **only** as Supabase Edge Function secrets:

| Secret | What it is |
|---|---|
| `GMAIL_CLIENT_ID` | OAuth client ID (ends in `.apps.googleusercontent.com`) |
| `GMAIL_CLIENT_SECRET` | OAuth client secret |
| `GMAIL_REFRESH_TOKEN` | Refresh token issued to **prodxstoresupport@gmail.com** for the `gmail.send` scope |

Optional: `GMAIL_SENDER`. If you set it, it must be exactly `prodxstoresupport@gmail.com`;
any other value makes every send fail with `sender_not_approved` (a guard against mistakes).

Never paste these values into chat, GitHub, the website code or a document.

### 1. Google Cloud project and Gmail API

1. Sign in to <https://console.cloud.google.com> **as prodxstoresupport@gmail.com** (simplest:
   the project, the consent and the mailbox all belong to the same account).
2. Create a project, for example `prodxstore-email`.
3. **APIs & Services → Library →** search "Gmail API" → **Enable**.

### 2. OAuth consent screen (Google Auth Platform)

1. **APIs & Services → OAuth consent screen** (shown as *Google Auth Platform → Branding /
   Audience / Data access* in the newer console).
2. App name `ProdXStore`, support email and developer contact `prodxstoresupport@gmail.com`.
3. **Audience:** User type **External**.
4. **Data access → Add or remove scopes:** add only
   `https://www.googleapis.com/auth/gmail.send` (“Send email on your behalf”). Do not add
   read, modify or full-mail scopes.
5. **Publishing status: set it to "In production"** (Audience → Publish app).
   This matters: while the status is **Testing**, Google issues refresh tokens that **expire
   after 7 days**, and emails would stop with `token_invalid_grant`.
   Because `gmail.send` is a sensitive scope and the app isn't verified, Google shows an
   "unverified app" warning when you authorise it. That's expected for an app only you
   sign in to: choose **Advanced → Go to ProdXStore (unsafe)** for your own account.
   Verification is only needed if other people will authorise the app.

### 3. OAuth client

1. **Credentials → Create credentials → OAuth client ID**.
2. Application type **Web application**, name `pxs-checkout`.
3. **Authorised redirect URI:** `https://developers.google.com/oauthplayground`
4. Create. Keep the Client ID and Client secret open for the next step (don't save them in a file).

### 4. Get the refresh token (OAuth Playground)

1. Open <https://developers.google.com/oauthplayground> in a private window.
2. Click the ⚙ gear (top right) → tick **Use your own OAuth credentials** → paste the Client ID
   and Client secret. Leave "Access type: Offline" and "Force prompt: Consent Screen".
3. In "Input your own scopes" enter `https://www.googleapis.com/auth/gmail.send` → **Authorize APIs**.
4. Sign in as **prodxstoresupport@gmail.com** (not another account), pass the unverified-app
   warning as above, and allow "Send email on your behalf".
5. Click **Exchange authorization code for tokens**. Copy the **Refresh token**.
6. Remove the client credentials from the Playground (gear → untick) and close the window.

### 5. Store the secrets in Supabase

Supabase dashboard → project `xjqbhktzhhivbpgnqwgm` → **Edge Functions → Secrets** → add
`GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`. Values must have no spaces or
quotes around them. Secrets apply to the next request; no redeploy is needed.

You can delete `RESEND_API_KEY` if it exists; nothing uses it any more.

### 6. Check the setup without emailing a customer

The `email_test` action needs the existing `PXS_TEST_ACCESS_KEY` and can only send to
prodxstoresupport@gmail.com itself (the recipient is fixed in code):

```bash
# status only (booleans, no values)
curl -s -X POST https://xjqbhktzhhivbpgnqwgm.supabase.co/functions/v1/pxs-checkout \
  -H 'Content-Type: application/json' \
  -d '{"action":"email_test","test_key":"<your PXS_TEST_ACCESS_KEY>"}'

# send one "[TEST] ProdXStore email check" to the support inbox
curl -s -X POST https://xjqbhktzhhivbpgnqwgm.supabase.co/functions/v1/pxs-checkout \
  -H 'Content-Type: application/json' \
  -d '{"action":"email_test","test_key":"<your PXS_TEST_ACCESS_KEY>","send":true}'
```

Expected: `{"ok":true,...,"message_id":"..."}` and the email arrives in the support inbox's
**Sent** folder (and Inbox, since it's sent to itself). Then run a sandbox purchase
(`/checkout/<slug>#test=<key>`) with an address you own: the `[TEST ORDER]` email must arrive
from prodxstoresupport@gmail.com.

## How delivery behaves

- **Once per order.** The order row is "claimed" (`email_status = sending`) before sending, so
  the browser confirmation and the Razorpay webhook can't both send it. A failed email
  (`failed`) is retried the next time the webhook is delivered for that payment, or from HQ
  with "Resend". A successful email is never sent again automatically.
- **Controlled retries.** Up to 3 attempts (0.5 s, 1.5 s apart) for Gmail 5xx and rate-limit
  (`rateLimitExceeded`) errors. A 401 refreshes the access token once and retries. Daily-limit,
  permission and bad-request errors are not retried. If the connection to Gmail drops before
  any response, the send is **not** retried (Gmail may already have accepted it, and a retry
  could duplicate the email).
- **Payments and downloads never depend on email.** A failure only sets
  `email_status = failed` and `email_error = <code>: <short reason>` on the order.
- **Logs** contain only an event name, the order number, an error code and the attempt count.
  No address, token, secret or email content is logged.
- **Access tokens** (valid about 1 hour) are fetched with the refresh token and cached in the
  function instance until a minute before expiry.

`email_status` values: `sent`, `failed`, `not_configured` (Gmail secrets missing), `sending`
(in progress). Error codes you may see in `email_error`:

| Code | Meaning | What to do |
|---|---|---|
| `token_invalid_grant` | Refresh token expired or revoked (Testing status, password change, access removed) | Set publishing status to In production, repeat step 4, replace `GMAIL_REFRESH_TOKEN` |
| `token_invalid_client` | Client ID/secret wrong or deleted | Re-check `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` |
| `token_missing_gmail_send_scope` | Token was issued without `gmail.send` | Repeat step 4 with the right scope |
| `gmail_429: dailyLimitExceeded` | Gmail daily sending limit reached | Wait up to 24 h, then use HQ "Resend" |
| `gmail_403: ...` | Gmail API not enabled, or account restricted | Check step 1 and the Gmail account |
| `sender_not_approved` | `GMAIL_SENDER` is set to another address | Remove it or set it to prodxstoresupport@gmail.com |
| `invalid_recipient` | Order's email address is malformed | Correct the address, then Resend |

## Limits and expiry to keep in mind

- **Sending limit (free Gmail account):** Gmail's help page for personal accounts gives a limit
  of about **500 emails a day** (and 500 recipients in one email), on a rolling 24-hour basis.
  Past it, sending stops for 1 to 24 hours. Each order sends one email, so this is roughly 500
  orders a day. If sales approach that, move to Google Workspace or a transactional email provider.
- **Refresh token expiry:** 7 days while the consent screen is in **Testing**; in **In production**
  it lasts until revoked. It is also revoked if you remove the app's access in the Google account
  security settings, and may be revoked after a password change or if unused for 6 months.
- **Access tokens** last about an hour and are renewed automatically.
- **Gmail API project quota** (per user per minute) is far above this store's volume. Google has
  announced Gmail API billing tiers from 1 April 2027; this volume is far below the no-charge
  allowance, but check the Gmail API quota page if usage grows.
- Emails sent from a free @gmail.com address to customers can land in spam more often than mail
  from a verified business domain. Ask test buyers to check their spam folder.

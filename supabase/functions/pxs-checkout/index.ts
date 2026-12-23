// ProdXStore checkout API (public). Creates Razorpay orders, verifies payments and
// delivers paid products (private download link + order email sent through Gmail).
//
// Secrets in Supabase (Edge Functions -> Secrets):
//   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET                      (payments)
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET   (product files)
//   GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN (order emails via Gmail API, see _shared/gmail.ts)
//   RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET            (TEST payments, optional)
//   PXS_TEST_ACCESS_KEY                                       (who may start a TEST payment)
// TEST payments: the checkout page sends mode "test" plus the test access key. They use the
// Razorpay TEST keys, are stored with payment_env = 'test' (hidden from HQ, own invoice series)
// and never count as live sales. Live behaviour is unchanged.
// Files can also live in Supabase Storage (pxs_product_files, service role only).
// Without the R2 secrets, or for products without a file_key, buyers keep going to the
// product's thank_you_url exactly as before.
import { createClient } from "npm:@supabase/supabase-js@2";
import { AwsClient } from "npm:aws4fetch@1.0.20";
import { APPROVED_SENDER, gmailConfig, gmailStatus, sendMail } from "../_shared/gmail.ts";

const KEY_ID = Deno.env.get("RAZORPAY_KEY_ID") ?? "";
const KEY_SECRET = Deno.env.get("RAZORPAY_KEY_SECRET") ?? "";
const TEST_KEY_ID = Deno.env.get("RAZORPAY_TEST_KEY_ID") ?? "";
const TEST_KEY_SECRET = Deno.env.get("RAZORPAY_TEST_KEY_SECRET") ?? "";
const TEST_ACCESS = Deno.env.get("PXS_TEST_ACCESS_KEY") ?? "";
type Env = "live" | "test";
const keysFor = (env: Env) => env === "test" ? { id: TEST_KEY_ID, secret: TEST_KEY_SECRET } : { id: KEY_ID, secret: KEY_SECRET };
const TEST_READY = Boolean(TEST_KEY_ID.startsWith("rzp_test_") && TEST_KEY_SECRET && TEST_ACCESS.length >= 24);
/** Which TEST_READY condition holds. Booleans only; safe to log. */
const testConfigCheck = () => ({
  key_id_present: TEST_KEY_ID.length > 0,
  key_id_starts_rzp_test: TEST_KEY_ID.startsWith("rzp_test_"),
  key_id_starts_rzp_live: TEST_KEY_ID.startsWith("rzp_live_"),
  key_id_has_outer_whitespace_or_quotes: TEST_KEY_ID !== TEST_KEY_ID.trim() || /^["']|["']$/.test(TEST_KEY_ID),
  key_secret_present: TEST_KEY_SECRET.length > 0,
  access_key_present: TEST_ACCESS.length > 0,
  access_key_at_least_24: TEST_ACCESS.length >= 24,
  test_ready: TEST_READY,
});
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const R2 = {
  account: Deno.env.get("R2_ACCOUNT_ID") ?? "",
  key: Deno.env.get("R2_ACCESS_KEY_ID") ?? "",
  secret: Deno.env.get("R2_SECRET_ACCESS_KEY") ?? "",
  bucket: Deno.env.get("R2_BUCKET") ?? "",
};
const R2_READY = Boolean(R2.account && R2.key && R2.secret && R2.bucket);
const PAY_ORIGIN = "https://pay.prodxstore.com";
const SUPPORT = APPROVED_SENDER; // customer emails come from, and replies go to, this address

const db = createClient(Deno.env.get("SUPABASE_URL")!, SERVICE_KEY, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const clean = (v: unknown, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");
// Campaign parameters the buyer arrived with (utm_*). Only these keys, short printable values; stored in the
// Razorpay order notes (which HQ reads as the sale's source). Nothing here affects price or delivery.
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;
function attribution(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object") return out;
  for (const k of UTM_KEYS) {
    const raw = (v as Record<string, unknown>)[k];
    const val = typeof raw === "string" ? raw.replace(/[^\w .:/@+\-]/g, "").trim().slice(0, 100) : "";
    if (val) out[k] = val;
  }
  return out;
}
const UUID = /^[0-9a-f-]{36}$/i;
const TOKEN = /^[0-9a-f]{48}$/;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const rupees = (p: number) => "₹" + (p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const MAX_OFFERS = 3;

/** Add-ons that can be bought with a product right now in this environment (server prices only). */
async function offerQuote(slug: string, env: Env) {
  const { data, error } = await db.rpc("pxs_offer_quote", { p_parent_slug: slug, p_env: env });
  if (error) throw error;
  return (data ?? []) as { offer_id: string; code: string; title: string; description: string | null; price_paise: number; product_id: string; product_name: string }[];
}
const publicOffer = (q: any) => ({ id: q.offer_id, title: q.title, description: q.description, price_paise: q.price_paise, product_name: q.product_name });

/** Test-mode gate shared by create and offers. Returns an error response, or null when allowed. */
function testGate(body: any) {
  if (!TEST_READY) {
    // Sanitized diagnostics: booleans only, never the values or their lengths.
    console.warn(JSON.stringify({ event: "pxs_test_config", ...testConfigCheck() }));
    return json({ error: "Test payments are not configured" }, 503);
  }
  if (!safeEqual(clean(body.test_key, 128), TEST_ACCESS)) return json({ error: "Test checkout is not available" }, 403);
  return null;
}

async function hmacHex(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function rzp(path: string, init: RequestInit = {}, env: Env = "live") {
  const k = keysFor(env);
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${k.id}:${k.secret}`) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.description ?? "Razorpay error");
  return data;
}

async function startPayment(order: any, amount: number, kind: string, product: any, utm: Record<string, string> = {}) {
  const env: Env = order.payment_env === "test" ? "test" : "live";
  const rOrder = await rzp("/orders", {
    method: "POST",
    body: JSON.stringify({
      amount, currency: "INR", receipt: `${order.order_no}-${kind}`.slice(0, 40),
      notes: {
        source: "prodxstore", order_no: order.order_no, kind, product: order.product_name,
        ...(product?.product_code ? { product_code: product.product_code } : {}), ...(env === "test" ? { env } : {}),
        ...utm,
      },
    }),
  }, env);
  const { error } = await db.from("pxs_transactions").insert({
    order_id: order.id, product_id: order.product_id, product_name: order.product_name, kind,
    customer_name: order.customer_name, email: order.email, phone: order.phone,
    amount_paise: amount, razorpay_order_id: rOrder.id, status: "created", payment_env: env,
  });
  if (error) throw error;
  return {
    key_id: keysFor(env).id, razorpay_order_id: rOrder.id, amount, currency: "INR", test_mode: env === "test",
    order_id: order.id, order_no: order.order_no, kind,
    product_name: order.product_name,
    prefill: { name: order.customer_name, email: order.email, contact: order.phone },
    thank_you_url: product?.thank_you_url ?? null,
  };
}

// ---------------------------------------------------------------- delivery

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Short-lived (5 min) signed R2 URL that downloads the file as an attachment. */
async function signedFileUrl(key: string) {
  const client = new AwsClient({ accessKeyId: R2.key, secretAccessKey: R2.secret, service: "s3", region: "auto" });
  const path = key.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`https://${R2.account}.r2.cloudflarestorage.com/${R2.bucket}/${path}`);
  url.searchParams.set("X-Amz-Expires", "300");
  const name = key.split("/").pop()!.replace(/"/g, "");
  url.searchParams.set("response-content-disposition", `attachment; filename="${name}"`);
  const signed = await client.sign(new Request(url, { method: "GET" }), { aws: { signQuery: true } });
  return signed.url;
}

/** Private product file: Supabase Storage (pxs_product_files) or R2 (pxs_products.file_key). */
async function productFile(p: any): Promise<string | null> {
  const { data: f } = await db.from("pxs_product_files").select("storage, bucket, object_path").eq("product_id", p.id).maybeSingle();
  if (f?.storage === "supabase") return `supabase:${f.bucket}/${f.object_path}`;
  return p.file_key ?? null;
}
const fileReady = (key: string | null) => Boolean(key && (key.startsWith("supabase:") || R2_READY));

/** Short-lived (60 s) signed URL for a file key from pxs_claim_download. */
async function signedDownloadUrl(key: string) {
  if (!key.startsWith("supabase:")) return await signedFileUrl(key);
  const rest = key.slice("supabase:".length);
  const bucket = rest.slice(0, rest.indexOf("/")), path = rest.slice(rest.indexOf("/") + 1);
  const { data, error } = await db.storage.from(bucket).createSignedUrl(path, 60, { download: path.split("/").pop() });
  if (error || !data?.signedUrl) throw error ?? new Error("Could not sign the download");
  return data.signedUrl;
}

const GUARANTEE = "Covered by our 7-day money-back guarantee.";

type DlLink = { product_name: string; download_url: string; slug?: string; kind?: string };

function deliveryEmail(o: any, links: DlLink[], expires: Date, maxDownloads: number, invoice: string | null, note: string | null, pending: string[] = []) {
  const test = o.payment_env === "test";
  const link = links[0].download_url;
  const many = links.length > 1;
  const btn = (href: string, label: string) => `<a href="${esc(href)}" style="display:inline-block;background:#ff7c0a;color:#1a0f05;font-weight:700;font-size:16px;text-decoration:none;padding:14px 26px;border-radius:12px">${label}</a>`;
  const buttons = many
    ? links.map((l) => `<p style="margin:0 0 6px;color:#ffffff;font-size:15px;font-weight:700">${esc(l.product_name)}</p><p style="margin:0 0 16px">${btn(l.download_url, "Download")}</p>`).join("")
    : btn(link, "Download your files");
  const until = expires.toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
  const html = `<!doctype html><html><body style="margin:0;background:#161413;font-family:Arial,Helvetica,sans-serif;color:#f7f5f3">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#161413;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#1f1c1a;border:1px solid #34302d;border-radius:14px">
<tr><td style="padding:28px 28px 8px"><div style="font-size:18px;font-weight:700">Prod<span style="color:#ff7c0a">X</span>Store</div></td></tr>
<tr><td style="padding:8px 28px 0"><h1 style="font-size:22px;margin:12px 0 6px;color:#ffffff">Your download is ready</h1>
<p style="margin:0 0 4px;color:#c9c3be;font-size:15px">Hi ${esc(o.customer_name)}, thank you for buying <b style="color:#fff">${esc(o.product_name)}</b>.</p></td></tr>
<tr><td style="padding:22px 28px">${buttons}
<p style="margin:14px 0 0;color:#a8a09a;font-size:13px">${many ? `Each private link works until ${until} and for up to ${maxDownloads} downloads.` : `This private link works until ${until} and for up to ${maxDownloads} downloads.`} Please don't share ${many ? "them" : "it"}.</p>
${pending.length ? `<p style="margin:14px 0 0;color:#fbbf24;font-size:13px">Still being prepared: <b>${pending.map(esc).join(", ")}</b>. We'll email ${pending.length > 1 ? "their links" : "its link"} as soon as ${pending.length > 1 ? "they are" : "it is"} ready.</p>` : ""}</td></tr>
<tr><td style="padding:0 28px 22px"><table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13px;color:#c9c3be">
<tr><td style="padding:2px 14px 2px 0;color:#a8a09a">Order</td><td>${esc(o.order_no)}</td></tr>
${invoice ? `<tr><td style="padding:2px 14px 2px 0;color:#a8a09a">Invoice</td><td>${esc(invoice)}</td></tr>` : ""}
<tr><td style="padding:2px 14px 2px 0;color:#a8a09a">Amount paid</td><td>${rupees(o.paid_paise)}</td></tr></table></td></tr>
${test ? `<tr><td style="padding:0 28px 16px"><p style="margin:0;color:#fbbf24;font-size:13px"><b>TEST ORDER</b>: paid with Razorpay test mode. No real money was charged.</p></td></tr>` : ""}
<tr><td style="padding:0 28px 26px;border-top:1px solid #34302d"><p style="margin:16px 0 0;color:#a8a09a;font-size:13px;line-height:1.5">
${esc(note ?? GUARANTEE)} Need help? Reply to this email or write to <a href="mailto:${SUPPORT}" style="color:#ff9a3d">${SUPPORT}</a> with your order number.</p></td></tr>
</table></td></tr></table></body></html>`;
  const dlText = many
    ? links.map((l) => `${l.product_name}\nDownload: ${l.download_url}`).join("\n\n") + `\n(Each link works until ${until}, up to ${maxDownloads} downloads. Please don't share them.)`
    : `Download: ${link}\n(Works until ${until}, up to ${maxDownloads} downloads. Please don't share it.)`;
  const pendingText = pending.length ? `\n\nStill being prepared: ${pending.join(", ")}. We'll email ${pending.length > 1 ? "their links" : "its link"} as soon as ${pending.length > 1 ? "they are" : "it is"} ready.` : "";
  const text = `Your download is ready\n\nHi ${o.customer_name}, thank you for buying ${o.product_name}.\n\n${dlText}${pendingText}\n\nOrder: ${o.order_no}${invoice ? `\nInvoice: ${invoice}` : ""}\nAmount paid: ${rupees(o.paid_paise)}${test ? "\n\nTEST ORDER: Razorpay test mode, no real money was charged." : ""}\n\n${note ?? GUARANTEE} Help: ${SUPPORT}`;
  return { subject: `${test ? "[TEST ORDER] " : ""}Your download: ${o.product_name} (Order ${o.order_no})`, html, text };
}

/** Is this product's private file present? Supabase Storage objects are checked, R2 keys are trusted. */
async function fileExists(productId: string) {
  const { data, error } = await db.rpc("pxs_file_ready", { p_product_id: productId });
  return !error && data === true;
}

/**
 * Create (or reuse) the order's private download link(s) and email them.
 *
 * Orders with add-ons (pxs_order_items) are fulfilled item by item: an item that already has a link keeps
 * it; an item whose file can't be served yet is marked failed and retried on the next call (verify,
 * webhook, admin resend) without touching the items already delivered. `complete` is true only when every
 * active item has a link. Every other order keeps exactly one link for its product, as before.
 *
 * Email: sent once when everything is delivered; when only some items could be delivered, an email with
 * those links (and a "still being prepared" note) is sent and email_status is 'partial', and the full
 * email goes out once the rest is delivered. Returns null when the order isn't paid or (old path) the
 * product isn't delivered as a private file (caller falls back to thank_you_url).
 * force=true (admin "resend"): resets the links' expiry and download count and always emails.
 */
async function deliver(orderId: string, force = false) {
  const { data: o } = await db.from("pxs_orders").select("*").eq("id", orderId).maybeSingle();
  if (!o || o.status !== "paid") return null;
  const { data: items } = await db.from("pxs_order_items")
    .select("id, product_id, product_name, kind, status, fulfillment_status, delivery_attempts").eq("order_id", o.id);
  const itemized = Array.isArray(items) && items.length > 0;
  const sel = "id, slug, name, file_key, download_limit, download_days, download_page, delivery_note";

  const links: DlLink[] = [];
  const pending: string[] = [];
  let first: any = null, main: any = null;

  async function issueLink(p: any) {
    const expires = new Date(Date.now() + (p.download_days || 7) * 86400_000);
    await db.from("pxs_downloads").upsert({
      order_id: o.id, product_id: p.id, token: newToken(),
      max_downloads: p.download_limit || 5, expires_at: expires.toISOString(),
    }, { onConflict: "order_id,product_id", ignoreDuplicates: true });
    if (force) {
      await db.from("pxs_downloads").update({ download_count: 0, expires_at: expires.toISOString(), max_downloads: p.download_limit || 5 })
        .eq("order_id", o.id).eq("product_id", p.id);
    }
    const { data: d } = await db.from("pxs_downloads").select("*").eq("order_id", o.id).eq("product_id", p.id).maybeSingle();
    return d;
  }

  if (!itemized) {
    // Old path, unchanged: one link for the order's product.
    const { data: p } = await db.from("pxs_products").select(sel).eq("id", o.product_id).maybeSingle();
    if (!p || !fileReady(await productFile(p))) return null;
    const d = await issueLink(p);
    if (!d) return null;
    links.push({ product_name: o.product_name, download_url: `${PAY_ORIGIN}${p.download_page || "/d/"}${d.token}`, slug: p.slug, kind: "main" });
    first = d; main = p;
  } else {
    const active = items!.filter((i: any) => i.status === "active")
      .sort((a: any, b: any) => (a.kind === "main" ? 0 : 1) - (b.kind === "main" ? 0 : 1));
    for (const it of active) {
      const { data: p } = await db.from("pxs_products").select(sel).eq("id", it.product_id).maybeSingle();
      let d: any = null, err: string | null = null;
      // A link that was already issued is always kept, even if the file check would fail now.
      const { data: existing } = await db.from("pxs_downloads").select("id").eq("order_id", o.id).eq("product_id", it.product_id).maybeSingle();
      if (!p) err = "product_missing";
      else if (!existing && !(fileReady(await productFile(p)) && await fileExists(p.id))) err = "file_unavailable";
      else {
        try { d = await issueLink(p); } catch { d = null; }
        if (!d) err = "link_not_created";
      }
      if (d && p) {
        links.push({ product_name: p.name, download_url: `${PAY_ORIGIN}${p.download_page || "/d/"}${d.token}`, slug: p.slug, kind: it.kind });
        if (!first) { first = d; main = p; }
        if (it.fulfillment_status !== "delivered") {
          await db.from("pxs_order_items").update({ fulfillment_status: "delivered", fulfillment_error: null, fulfilled_at: new Date().toISOString(), delivery_attempts: (it.delivery_attempts || 0) + 1 }).eq("id", it.id);
        }
      } else {
        pending.push(it.product_name);
        await db.from("pxs_order_items").update({ fulfillment_status: "failed", fulfillment_error: err, delivery_attempts: (it.delivery_attempts || 0) + 1 }).eq("id", it.id);
        console.error(JSON.stringify({ event: "pxs_item_not_delivered", order: o.order_no, item: it.id, reason: err }));
      }
    }
  }
  const complete = pending.length === 0;

  // Email. The conditional update ("claim") stops the browser verify call and the Razorpay webhook from
  // both sending it. A partial email is upgraded to the full one once every item is delivered.
  // Email failures are recorded on the order and never undo the payment or the download links.
  let emailed = o.email_status === "sent" || o.email_status === "partial";
  const gmail = gmailConfig();
  if (!links.length) {
    // Nothing deliverable yet: no email; the next attempt will try again.
  } else if (!gmail.configured || !gmail.senderOk) {
    const status = gmail.configured ? "failed" : "not_configured";
    if (!emailed) await db.from("pxs_orders").update({ email_status: status, email_error: gmail.configured ? "sender_not_approved" : null }).eq("id", o.id);
  } else if (force || o.email_status !== "sent") {
    const upgradable = complete ? "email_status.is.null,email_status.in.(failed,not_configured,partial)" : "email_status.is.null,email_status.in.(failed,not_configured)";
    const { data: claimed } = await db.from("pxs_orders").update({ email_status: "sending", email_error: null })
      .eq("id", o.id).or(force ? "id.not.is.null" : upgradable)
      .select("id").maybeSingle();
    if (claimed) {
      const { data: tx } = await db.from("pxs_transactions").select("invoice_no").eq("order_id", o.id)
        .eq("status", "success").order("paid_at", { ascending: false }).limit(1).maybeSingle();
      const mail = deliveryEmail(o, links, new Date(first.expires_at), first.max_downloads, tx?.invoice_no ?? null, main.delivery_note ?? null, pending);
      const sent = await sendMail({ to: o.email, ...mail, headers: { "X-PXS-Order": o.order_no } });
      if (sent.ok) {
        emailed = true;
        await db.from("pxs_orders").update({ email_status: complete ? "sent" : "partial", email_sent_at: new Date().toISOString(), email_error: complete ? null : `pending: ${pending.join(", ")}`.slice(0, 300) }).eq("id", o.id);
      } else {
        // Safe to log: an error code and attempt count only, no address, token or content.
        console.error(JSON.stringify({ event: "pxs_email_failed", order: o.order_no, code: sent.code, attempts: sent.attempts }));
        await db.from("pxs_orders").update({ email_status: "failed", email_error: `${sent.code}: ${sent.detail}`.slice(0, 300) }).eq("id", o.id);
      }
    }
  }
  return {
    download_url: links[0]?.download_url ?? null, downloads: links, pending, complete, emailed, email: o.email,
    expires_at: first?.expires_at ?? null, max_downloads: first?.max_downloads ?? null,
  };
}

async function isAdmin(req: Request) {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return false;
  const { data } = await db.auth.getUser(jwt);
  if (!data?.user) return false;
  const { data: ok } = await db.rpc("is_admin", { _user_id: data.user.id });
  return ok === true;
}

// ---------------------------------------------------------------- handler

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }

  try {
    // ---- Download page (/d/<token>) — does not need Razorpay keys
    if (body.action === "download_info" || body.action === "download") {
      const token = clean(body.token, 64);
      if (!TOKEN.test(token)) return json({ error: "This download link is not valid." }, 404);
      if (body.action === "download_info") {
        const { data: d } = await db.from("pxs_downloads")
          .select("expires_at, max_downloads, download_count, product_id, pxs_orders(id, order_no, product_name, status), pxs_products(name)")
          .eq("token", token).maybeSingle();
        if (!d) return json({ error: "This download link is not valid." }, 404);
        const o: any = (d as any).pxs_orders;
        // Orders with add-ons: show which product this link is for, and refuse a refunded item.
        const { data: item } = o?.id ? await db.from("pxs_order_items").select("status").eq("order_id", o.id).eq("product_id", (d as any).product_id).maybeSingle() : { data: null };
        return json({
          product_name: item ? (d as any).pxs_products?.name ?? o?.product_name : o?.product_name, order_no: o?.order_no, expires_at: d.expires_at,
          downloads_left: Math.max(d.max_downloads - d.download_count, 0),
          expired: new Date(d.expires_at) < new Date(), paid: o?.status === "paid" && item?.status !== "refunded",
        });
      }
      if (!R2_READY) {
        // R2 products need the R2 secrets; files in Supabase Storage don't.
        const { data: dl } = await db.from("pxs_downloads").select("product_id").eq("token", token).maybeSingle();
        const { data: prod } = dl ? await db.from("pxs_products").select("id, file_key").eq("id", dl.product_id).maybeSingle() : { data: null };
        if (prod && !fileReady(await productFile(prod))) return json({ error: "Downloads are temporarily unavailable. Please email " + SUPPORT }, 503);
      }
      const { data: rows, error } = await db.rpc("pxs_claim_download", { p_token: token });
      if (error) throw error;
      const r = rows?.[0];
      const msg: Record<string, string> = {
        not_found: "This download link is not valid.",
        not_paid: "This order is not paid or was refunded.",
        expired: "This download link has expired.",
        limit: "This link has reached its download limit.",
        no_file: "This product's file isn't available yet.",
      };
      if (r?.result !== "ok") {
        return json({ error: `${msg[r?.result] ?? "Download failed."} Email ${SUPPORT}${r?.order_no ? ` with order ${r.order_no}` : ""} and we'll send a fresh link.` }, 410);
      }
      return json({ url: await signedDownloadUrl(r.file_key) });
    }

    // ---- Internal: Razorpay webhook asks us to deliver a paid order
    if (body.action === "deliver_internal") {
      const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!safeEqual(auth, SERVICE_KEY)) return json({ error: "Forbidden" }, 403);
      if (!UUID.test(body.order_id ?? "")) return json({ error: "Invalid order" }, 400);
      return json({ ok: true, delivery: await deliver(body.order_id) });
    }

    // ---- Owner check of the Gmail setup. Needs the test access key; the only possible
    // recipient is the support inbox itself, so it can never email a customer.
    if (body.action === "email_test") {
      if (TEST_ACCESS.length < 24 || !safeEqual(clean(body.test_key, 128), TEST_ACCESS)) return json({ error: "Forbidden" }, 403);
      const status = gmailStatus();
      if (body.send !== true || !status.ready) return json({ ok: status.ready, status });
      const when = new Date().toISOString();
      const sent = await sendMail({
        to: APPROVED_SENDER,
        subject: `[TEST] ProdXStore email check ${when}`,
        text: `This is a ProdXStore email check sent at ${when}.\nIf you can read this, order emails will be sent from ${APPROVED_SENDER}.`,
        html: `<p>This is a ProdXStore email check sent at ${esc(when)}.</p><p>If you can read this, order emails will be sent from <b>${APPROVED_SENDER}</b>.</p>`,
        headers: { "X-PXS-Order": "EMAIL-TEST" },
      });
      if (!sent.ok) console.error(JSON.stringify({ event: "pxs_email_test_failed", code: sent.code, attempts: sent.attempts }));
      return json(sent.ok ? { ok: true, status, message_id: sent.id, attempts: sent.attempts } : { ok: false, status, code: sent.code, detail: sent.detail, attempts: sent.attempts }, sent.ok ? 200 : 502);
    }

    // ---- HQ: resend an order's download email (admins only)
    if (body.action === "admin_resend") {
      if (!(await isAdmin(req))) return json({ error: "Forbidden" }, 403);
      if (!UUID.test(body.order_id ?? "")) return json({ error: "Invalid order" }, 400);
      const delivery = await deliver(body.order_id, true);
      if (!delivery) return json({ error: "This order is not paid, or its product has no file in storage yet" }, 400);
      if (!delivery.complete) return json({ ok: false, error: `Not delivered yet: ${delivery.pending.join(", ")}`, delivery }, 409);
      return json({ ok: true, delivery });
    }

    // 0) Add-ons the checkout page may show for a product (none when no offer is switched on)
    if (body.action === "offers") {
      const env: Env = body.mode === "test" ? "test" : "live";
      if (env === "test") { const denied = testGate(body); if (denied) return denied; }
      const slug = clean(body.slug, 80);
      const { data: product } = await db.from("pxs_products").select("name, price_paise, sales_enabled, is_active, currency").eq("slug", slug).eq("is_active", true).maybeSingle();
      if (!product || product.currency !== "INR") return json({ offers: [] });
      const open = env === "test" || product.sales_enabled !== false;
      return json({ name: product.name, base_paise: product.price_paise, currency: "INR", sales_open: open, offers: open ? (await offerQuote(slug, env)).map(publicOffer) : [] });
    }

    // 1) New purchase: full price or deposit (live), or a TEST purchase
    if (body.action === "create") {
      const env: Env = body.mode === "test" ? "test" : "live";
      if (env === "test") {
        const denied = testGate(body);
        if (denied) return denied;
      } else if (!KEY_ID || !KEY_SECRET) return json({ error: "Payments are not configured yet" }, 503);
      const slug = clean(body.slug, 80);
      const plan = body.plan === "deposit" ? "deposit" : "full";
      const name = clean(body.name, 80), email = clean(body.email, 120).toLowerCase(), phone = clean(body.phone, 20);
      const { data: product } = await db.from("pxs_products").select("*")
        .eq("slug", slug).eq("is_active", true).maybeSingle();
      if (!product) return json({ error: "Product not found" }, 404);
      const phoneOk = product.phone_required === false ? (!phone || /^\+?[0-9 ]{10,15}$/.test(phone)) : /^\+?[0-9 ]{10,15}$/.test(phone);
      if (!name || !/^\S+@\S+\.\S+$/.test(email) || !phoneOk)
        return json({ error: product.phone_required === false ? "Please enter a valid name and email" : "Please enter a valid name, email and phone number" }, 400);
      if (env === "live" && product.sales_enabled === false) return json({ error: "This product is not on sale yet" }, 400);
      if (product.coming_soon) return json({ error: "This product is coming soon" }, 400);
      if (product.external_checkout_url || product.currency !== "INR")
        return json({ error: "This product is not sold through this checkout" }, 400);
      if (plan === "deposit" && !product.deposit_paise) return json({ error: "Part payment is not available for this product" }, 400);

      // Optional add-ons (order bump). The browser sends only the offer IDs it showed, with the price it
      // showed; the server prices everything. Without add-ons the order is created exactly as before.
      const reqOffers = body.offers === undefined || body.offers === null ? [] : body.offers;
      // The page sends the total it showed. If the base price changed since, ask the buyer to confirm again.
      if (Array.isArray(reqOffers) && !reqOffers.length && plan === "full" && body.expected_total_paise !== undefined && body.expected_total_paise !== product.price_paise)
        return json({ error: "The price has changed. Please review the new total and confirm again.", code: "price_changed", base_paise: product.price_paise, offers: (await offerQuote(slug, env)).map(publicOffer) }, 409);
      if (!Array.isArray(reqOffers) || reqOffers.length > MAX_OFFERS) return json({ error: "This add-on can't be added. Please reload the page." }, 400);
      if (reqOffers.length) {
        const ids = reqOffers.map((x: any) => clean(x?.id, 40));
        if (ids.some((id: string) => !UUID.test(id)) || new Set(ids).size !== ids.length)
          return json({ error: "This add-on can't be added. Please reload the page." }, 400);
        if (plan !== "full") return json({ error: "Add-ons can't be combined with part payment" }, 400);
        const quote = await offerQuote(slug, env);
        const byId = new Map(quote.map((q) => [q.offer_id, q]));
        if (ids.some((id: string) => !byId.has(id)))
          return json({ error: "An add-on you selected is no longer available. Please review your order.", code: "offer_unavailable", offers: quote.map(publicOffer), base_paise: product.price_paise }, 409);
        const total = product.price_paise + ids.reduce((sum: number, id: string) => sum + byId.get(id)!.price_paise, 0);
        const shownChanged = reqOffers.some((x: any) => !Number.isInteger(x?.price_paise) || x.price_paise !== byId.get(clean(x.id, 40))!.price_paise);
        if (shownChanged || body.expected_total_paise !== total)
          return json({ error: "The price has changed. Please review the new total and confirm again.", code: "price_changed", offers: quote.map(publicOffer), base_paise: product.price_paise }, 409);
        const { data: rows, error: rpcErr } = await db.rpc("pxs_create_order_with_offers", {
          p_slug: slug, p_env: env, p_customer_name: name, p_email: email, p_phone: phone || "",
          p_order_no: env === "test" ? `PXS-TEST-${Date.now().toString(36).toUpperCase()}${newToken().slice(0, 4).toUpperCase()}` : null,
          p_offer_ids: ids,
        });
        if (rpcErr) {
          if (/PXS_OFFER_/.test(rpcErr.message ?? "")) return json({ error: "An add-on you selected is no longer available. Please review your order.", code: "offer_unavailable" }, 409);
          throw rpcErr;
        }
        const bumped = Array.isArray(rows) ? rows[0] : rows;
        if (!bumped || bumped.total_paise !== total) throw new Error("order total mismatch");
        return json(await startPayment(bumped, bumped.total_paise, "full", product, attribution(body.attribution)));
      }

      const { data: order, error } = await db.from("pxs_orders").insert({
        product_id: product.id, product_name: product.name, customer_name: name, email, phone: phone || null,
        payment_plan: plan, total_paise: product.price_paise, payment_env: env,
        // Test orders get their own numbers so the live PXS- order series isn't used up.
        ...(env === "test" ? { order_no: `PXS-TEST-${Date.now().toString(36).toUpperCase()}${newToken().slice(0, 4).toUpperCase()}` } : {}),
      }).select().single();
      if (error) throw error;
      const amount = plan === "deposit" ? product.deposit_paise : product.price_paise;
      return json(await startPayment(order, amount, plan, product, attribution(body.attribution)));
    }

    // 2) Look up an order (for the "pay balance" page)
    if (body.action === "order") {
      if (!UUID.test(body.order_id ?? "")) return json({ error: "Invalid order" }, 400);
      const { data: o } = await db.from("pxs_orders")
        .select("order_no, product_name, customer_name, total_paise, paid_paise, status, payment_plan")
        .eq("id", body.order_id).maybeSingle();
      if (!o) return json({ error: "Order not found" }, 404);
      return json({ ...o, balance_paise: Math.max(o.total_paise - o.paid_paise, 0) });
    }

    // 3) Pay the remaining balance of a deposit order
    if (body.action === "balance") {
      if (!KEY_ID || !KEY_SECRET) return json({ error: "Payments are not configured yet" }, 503);
      if (!UUID.test(body.order_id ?? "")) return json({ error: "Invalid order" }, 400);
      const { data: order } = await db.from("pxs_orders").select("*").eq("id", body.order_id).maybeSingle();
      if (!order) return json({ error: "Order not found" }, 404);
      const balance = order.total_paise - order.paid_paise;
      if (order.status !== "partially_paid" || balance <= 0) return json({ error: "Nothing left to pay on this order" }, 400);
      const { data: product } = await db.from("pxs_products").select("thank_you_url").eq("id", order.product_id).maybeSingle();
      return json(await startPayment(order, balance, "balance", product));
    }

    // 4) Verify the payment signature returned by Razorpay Checkout, then deliver
    if (body.action === "verify") {
      const oid = clean(body.razorpay_order_id, 40), pid = clean(body.razorpay_payment_id, 40), sig = clean(body.razorpay_signature, 128);
      // The transaction (created by us) decides which keys and amount apply, never the browser.
      const { data: started } = await db.from("pxs_transactions").select("payment_env, amount_paise, product_id")
        .eq("razorpay_order_id", oid).maybeSingle();
      const env: Env = started?.payment_env === "test" ? "test" : "live";
      const secret = keysFor(env).secret;
      if (!oid || !pid || !started || !secret) return json({ error: "Payment could not be verified" }, 400);
      const expected = await hmacHex(secret, `${oid}|${pid}`);
      if (!safeEqual(expected, sig)) return json({ error: "Payment could not be verified" }, 400);

      // Strict checks for TEST payments and products delivered as private files: the payment must
      // belong to this order, match the amount and be captured. Other live products keep the
      // original signature-based confirmation (the webhook records capture as before).
      const { data: managedFile } = await db.from("pxs_product_files").select("product_id").eq("product_id", started.product_id).maybeSingle();
      const strict = env === "test" || Boolean(managedFile);
      let pay: any = null;
      try { pay = await rzp(`/payments/${pid}`, {}, env); } catch { /* details are optional unless strict */ }
      if (strict) {
        if (!pay) return json({ error: "We couldn't confirm the payment yet. It will be confirmed automatically; check your email shortly." }, 502);
        if (pay.order_id !== oid || pay.amount !== started.amount_paise || pay.currency !== "INR")
          return json({ error: "Payment could not be verified" }, 400);
        if (pay.status !== "captured")
          return json({ ok: true, pending: true, message: "Payment received, waiting for confirmation. You'll get an email as soon as it's confirmed." });
      }
      const { data: tx, error } = await db.from("pxs_transactions").update({
        status: "success", razorpay_payment_id: pid, method: pay?.method ?? null,
        fee_paise: pay?.fee ?? null, tax_paise: pay?.tax ?? null,
        paid_at: pay?.created_at ? new Date(pay.created_at * 1000).toISOString() : new Date().toISOString(),
        raw: pay,
      }).eq("razorpay_order_id", oid).neq("status", "success").select().maybeSingle();
      if (error) throw error;

      const { data: final } = await db.from("pxs_transactions")
        .select("invoice_no, order_id, product_id, amount_paise, kind").eq("razorpay_order_id", oid).maybeSingle();
      const { data: order } = await db.from("pxs_orders").select("status, total_paise, paid_paise, order_no").eq("id", final?.order_id).maybeSingle();
      const { data: product } = await db.from("pxs_products").select("thank_you_url").eq("id", final?.product_id).maybeSingle();

      let delivery = null;
      if (order?.status === "paid") {
        try { delivery = await deliver(final!.order_id); } catch (e) { console.error("deliver", e); }
      }
      // Facts for the browser's Purchase conversion: only for live orders that are fully paid, after the
      // payment was verified above. The browser dedupes by order number (event id), so repeats are harmless.
      let purchase = null;
      if (env === "live" && order?.status === "paid" && final) {
        const { data: items } = await db.from("pxs_order_items").select("product_id, price_paise, status").eq("order_id", final.order_id);
        const ids = (items?.length ? items.filter((i: any) => i.status === "active").map((i: any) => i.product_id) : [final.product_id]);
        const { data: prods } = await db.from("pxs_products").select("id, slug").in("id", ids);
        const slug = (id: string) => prods?.find((p: any) => p.id === id)?.slug ?? id;
        purchase = {
          event_id: `purchase_${order.order_no}`, value_paise: order.paid_paise, currency: "INR",
          contents: items?.length
            ? items.filter((i: any) => i.status === "active").map((i: any) => ({ id: slug(i.product_id), quantity: 1, item_price_paise: i.price_paise }))
            : [{ id: slug(final.product_id), quantity: 1, item_price_paise: order.paid_paise }],
        };
      }
      return json({
        ok: true, invoice_no: final?.invoice_no, order_no: order?.order_no, order_id: final?.order_id, purchase,
        order_status: order?.status, balance_paise: order ? Math.max(order.total_paise - order.paid_paise, 0) : 0,
        thank_you_url: order?.status === "paid" && !delivery ? product?.thank_you_url ?? null : null,
        delivery, already_recorded: !tx, test_mode: env === "test",
      });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});

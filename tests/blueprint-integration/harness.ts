// Local integration test for pxs-checkout + pxs-razorpay-webhook.
// Runs the real edge-function code against a local Postgres (with the live schema + migration)
// through a minimal PostgREST stand-in. Razorpay, Supabase Storage, Google OAuth and Gmail are simulated.
// Nothing here talks to the live Supabase project, Razorpay or Google.
// Run on a fresh database (fixed payment IDs): 00_baseline.sql, migrations/20261209_*.sql, 10_checks.sql,
// then `deno run -A harness.ts`.
import postgres from "npm:postgres@3.4.5";

const SB = "http://sb.local";
const sql = postgres({ host: "/tmp/pgx", port: 5499, user: "postgres", database: "t", max: 1, onnotice: () => {} });

// ---------------------------------------------------------------- env
const env: Record<string, string> = {
  SUPABASE_URL: SB, SUPABASE_SERVICE_ROLE_KEY: "service-key-local",
  RAZORPAY_KEY_ID: "rzp_live_LOCALFAKE", RAZORPAY_KEY_SECRET: "live-secret-local",
  RAZORPAY_TEST_KEY_ID: "rzp_test_LOCALFAKE", RAZORPAY_TEST_KEY_SECRET: "test-secret-local",
  PXS_TEST_ACCESS_KEY: "local-test-access-key-0123456789",
  RAZORPAY_WEBHOOK_SECRET: "live-webhook-local", RAZORPAY_TEST_WEBHOOK_SECRET: "test-webhook-local",
  GMAIL_CLIENT_ID: "local-client.apps.googleusercontent.com", GMAIL_CLIENT_SECRET: "GOCSPX-local-client-secret",
  GMAIL_REFRESH_TOKEN: "1//local-refresh-token-xyz",
};
for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);

// ---------------------------------------------------------------- mini PostgREST
const ident = (s: string) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error("bad ident " + s); return `"${s}"`; };
function parseVal(v: string) { return v === "null" ? null : v === "true" ? true : v === "false" ? false : v; }
function cond(col: string, expr: string, params: unknown[]): string {
  const c = ident(col);
  const m = expr.match(/^(not\.)?(eq|neq|is|in)\.(.*)$/s);
  if (!m) throw new Error("unsupported filter " + expr);
  const [, not, op, raw] = m;
  let out: string;
  if (op === "is") out = `${c} is ${raw === "null" ? "null" : raw}`;
  else if (op === "in") { const vals = raw.replace(/^\(|\)$/g, "").split(","); out = `${c}::text = any($${params.push(vals)}::text[])`; }
  else { params.push(parseVal(raw)); out = `${c}::text ${op === "eq" ? "=" : "<>"} $${params.length}::text`; }
  return not ? `not (${out})` : out;
}
function splitTop(s: string) { const out: string[] = []; let d = 0, cur = ""; for (const ch of s) { if (ch === "(") d++; if (ch === ")") d--; if (ch === "," && d === 0) { out.push(cur); cur = ""; } else cur += ch; } if (cur) out.push(cur); return out; }
function orCond(expr: string, params: unknown[]) {
  return "(" + splitTop(expr.replace(/^\(|\)$/g, "")).map((part) => { const i = part.indexOf("."); return cond(part.slice(0, i), part.slice(i + 1), params); }).join(" or ") + ")";
}
const RESERVED = new Set(["select", "order", "limit", "on_conflict", "columns", "or"]);
function where(q: URLSearchParams, params: unknown[]) {
  const parts: string[] = [];
  for (const [k, v] of q) { if (k === "or") parts.push(orCond(v, params)); else if (!RESERVED.has(k)) parts.push(cond(k, v, params)); }
  return parts.length ? " where " + parts.join(" and ") : "";
}
function selectList(table: string, sel: string | null) {
  if (!sel || sel === "*") return "t.*";
  return splitTop(sel).map((c) => {
    const e = c.match(/^([a-z_]+)\((.*)\)$/);
    if (e) { // embedded parent via <table>_id foreign key
      const parent = e[1], cols = e[2].split(",").map((x) => x.trim());
      const fk = parent.replace(/s$/, "").replace(/^pxs_/, "") + "_id";
      return `(select json_build_object(${cols.map((x) => `'${x}', p.${ident(x)}`).join(",")}) from ${ident(parent)} p where p.id = t.${ident(fk)}) as ${ident(parent)}`;
    }
    return "t." + ident(c.trim());
  }).join(", ");
}
async function rest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace("/rest/v1/", "");
  const params: unknown[] = [];
  const single = (req.headers.get("accept") ?? "").includes("vnd.pgrst.object");
  const prefer = req.headers.get("prefer") ?? "";
  const send = (rows: any[]) => {
    if (single) {
      if (rows.length === 1) return Response.json(rows[0]);
      return Response.json({ code: "PGRST116", message: "not one row" }, { status: 406 });
    }
    return Response.json(rows);
  };
  try {
    if (path.startsWith("rpc/")) {
      const fn = ident(path.slice(4)); const args = await req.json();
      const names = Object.keys(args);
      const rows = await sql.unsafe(`select * from ${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(",")})`, names.map((n) => args[n]));
      return Response.json(rows);
    }
    const table = ident(path);
    if (req.method === "GET") {
      const order = url.searchParams.get("order"); const limit = url.searchParams.get("limit");
      const ord = order ? " order by " + order.split(",").map((o) => { const [c, dir] = o.split("."); return `t.${ident(c)} ${dir === "desc" ? "desc" : "asc"}`; }).join(",") : "";
      const rows = await sql.unsafe(`select ${selectList(path, url.searchParams.get("select"))} from ${table} t${where(url.searchParams, params)}${ord}${limit ? " limit " + Number(limit) : ""}`, params as any[]);
      return send(rows);
    }
    const body = await req.json();
    const ret = url.searchParams.get("select") ? selectList(path, url.searchParams.get("select")) : "t.*";
    if (req.method === "POST") {
      const rowsIn = Array.isArray(body) ? body : [body];
      const cols = Object.keys(rowsIn[0]);
      const values = rowsIn.map((r) => "(" + cols.map((c) => { params.push(typeof r[c] === "object" && r[c] !== null ? JSON.stringify(r[c]) : r[c]); return `$${params.length}`; }).join(",") + ")").join(",");
      const conflict = url.searchParams.get("on_conflict");
      let tail = "";
      if (conflict) tail = prefer.includes("ignore-duplicates") ? ` on conflict (${conflict.split(",").map(ident).join(",")}) do nothing`
        : ` on conflict (${conflict.split(",").map(ident).join(",")}) do update set ${cols.map((c) => `${ident(c)} = excluded.${ident(c)}`).join(",")}`;
      const rows = await sql.unsafe(`with t as (insert into ${table} (${cols.map(ident).join(",")}) values ${values}${tail} returning *) select ${ret} from t`, params as any[]);
      return prefer.includes("return=representation") ? send(rows) : new Response(null, { status: 201 });
    }
    if (req.method === "PATCH") {
      const sets = Object.keys(body).map((c) => { params.push(typeof body[c] === "object" && body[c] !== null ? JSON.stringify(body[c]) : body[c]); return `${ident(c)} = $${params.length}`; }).join(",");
      const w = where(url.searchParams, params).replace(/\bt\./g, "");
      const rows = await sql.unsafe(`with t as (update ${table} set ${sets}${w.replaceAll('"', '"')} returning *) select ${ret} from t`, params as any[]);
      return prefer.includes("return=representation") ? send(rows) : new Response(null, { status: 204 });
    }
  } catch (e) {
    return Response.json({ code: "local", message: String((e as Error).message) }, { status: 400 });
  }
  return new Response("unsupported", { status: 500 });
}

// ---------------------------------------------------------------- Razorpay / Google / Storage mocks
export const rz = { orders: new Map<string, any>(), payments: new Map<string, any>(), auth: [] as string[], failFetch: false };
export const emails: any[] = [];
// Gmail: queue HTTP statuses (or [status, reason]) to fail the next sends; tokenError makes the refresh fail.
export const gm = { tokenCalls: 0, sendCalls: 0, failSends: [] as (number | [number, string])[], tokenError: "" as string, issued: [] as string[], expire: "" as string };
const b64dec = (x: string) => new TextDecoder().decode(Uint8Array.from(atob(x.replace(/\s+/g, "")), (c) => c.charCodeAt(0)));
const decWord = (v: string) => v.replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, x) => b64dec(x));
function parseMime(raw: string) {
  const mime = b64dec(raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4));
  const [head] = mime.split("\r\n\r\n");
  const h = (n: string) => decWord(head.match(new RegExp(`^${n}: (.*)$`, "mi"))?.[1] ?? "");
  const part = (t: string) => b64dec(mime.split(`Content-Type: ${t}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n`)[1]?.split("\r\n--")[0] ?? "");
  return { from: h("From"), replyTo: h("Reply-To"), to: h("To"), subject: h("Subject"), order: h("X-PXS-Order"), text: part("text/plain"), html: part("text/html"), mime };
}
async function google(req: Request) {
  const u = new URL(req.url);
  if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token") {
    gm.tokenCalls++;
    const f = new URLSearchParams(await req.text());
    if (gm.tokenError) return Response.json({ error: gm.tokenError, error_description: "Token has been expired or revoked." }, { status: 400 });
    if (f.get("grant_type") !== "refresh_token" || f.get("refresh_token") !== env.GMAIL_REFRESH_TOKEN || f.get("client_secret") !== env.GMAIL_CLIENT_SECRET) return Response.json({ error: "invalid_client" }, { status: 401 });
    const t = `ya29.local-access-${gm.tokenCalls}`; gm.issued.push(t);
    return Response.json({ access_token: t, expires_in: 3599, token_type: "Bearer", scope: "https://www.googleapis.com/auth/gmail.send" });
  }
  if (u.hostname === "gmail.googleapis.com" && u.pathname === "/gmail/v1/users/me/messages/send") {
    gm.sendCalls++;
    const auth = (req.headers.get("authorization") ?? "").replace("Bearer ", "");
    if (!gm.issued.includes(auth) || auth === gm.expire) return Response.json({ error: { code: 401, status: "UNAUTHENTICATED", errors: [{ reason: "authError" }] } }, { status: 401 });
    const f = gm.failSends.shift();
    if (f) { const [st, reason] = Array.isArray(f) ? f : [f, "backendError"]; return Response.json({ error: { code: st, errors: [{ reason }] } }, { status: st }); }
    const m = parseMime((await req.json()).raw); emails.push(m);
    return Response.json({ id: "gm_" + emails.length, threadId: "t", labelIds: ["SENT"] });
  }
  return Response.json({ error: "unsupported" }, { status: 404 });
}
let seq = 0;
async function razorpay(req: Request) {
  const u = new URL(req.url); rz.auth.push(req.headers.get("authorization") ?? "");
  if (u.pathname === "/v1/orders" && req.method === "POST") {
    const b = await req.json(); const id = `order_L${++seq}`;
    const o = { id, amount: b.amount, currency: b.currency, notes: b.notes, key: atob((req.headers.get("authorization") ?? "").slice(6)).split(":")[0] };
    rz.orders.set(id, o); return Response.json(o);
  }
  const m = u.pathname.match(/^\/v1\/payments\/(.+)$/);
  if (m) { if (rz.failFetch) return Response.json({ error: { description: "down" } }, { status: 500 }); const p = rz.payments.get(m[1]); return p ? Response.json(p) : Response.json({ error: { description: "not found" } }, { status: 404 }); }
  return Response.json({ error: { description: "unsupported" } }, { status: 400 });
}

let checkoutHandler: (r: Request) => Promise<Response>;
let webhookHandler: (r: Request) => Promise<Response>;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.origin === SB && u.pathname.startsWith("/rest/v1/")) return rest(req);
  if (u.origin === SB && u.pathname.startsWith("/storage/v1/object/sign/")) {
    const p = u.pathname.replace("/storage/v1/object/sign/", "");
    return Response.json({ signedURL: `/object/sign/${p}?token=signed-local` });
  }
  if (u.origin === SB && u.pathname === "/functions/v1/pxs-checkout") return checkoutHandler(req);
  if (u.hostname === "api.razorpay.com") return razorpay(req);
  if (u.hostname === "api.resend.com") throw new Error("Resend must not be called");
  if (u.hostname === "oauth2.googleapis.com" || u.hostname === "gmail.googleapis.com") return google(req);
  return realFetch(input, init);
};
const realServe = Deno.serve;
let capture: (h: any) => void = () => {};
(Deno as any).serve = (h: any) => { capture(h); return { finished: Promise.resolve(), shutdown() {} }; };
const FN = new URL("../../supabase/functions", import.meta.url).pathname;
// Capture error logs to prove no secret, token or customer address is ever logged.
const logs: string[] = [];
const realError = console.error;
console.error = (...a: unknown[]) => { logs.push(a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")); };
capture = (h) => (checkoutHandler = h); await import(`${FN}/pxs-checkout/index.ts`);
capture = (h) => (webhookHandler = h); await import(`${FN}/pxs-razorpay-webhook/index.ts`);
(Deno as any).serve = realServe;
const gmailMod = await import(`${FN}/_shared/gmail.ts`);
gmailMod.retryDelaysMs.splice(0, 2, 5, 5); // keep the retry pattern, shorten the waits

// ---------------------------------------------------------------- helpers
async function hmac(secret: string, msg: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const call = async (body: unknown) => { const r = await checkoutHandler(new Request(`${SB}/functions/v1/pxs-checkout`, { method: "POST", body: JSON.stringify(body) })); return { status: r.status, body: await r.json() }; };
const hook = async (evt: unknown, secret: string) => { const raw = JSON.stringify(evt); const r = await webhookHandler(new Request(`${SB}/functions/v1/pxs-razorpay-webhook`, { method: "POST", body: raw, headers: { "x-razorpay-signature": await hmac(secret, raw) } })); return r.status; };
const pay = (id: string, order: any, over: Record<string, unknown> = {}) => { const p = { id, order_id: order.id, amount: order.amount, currency: "INR", status: "captured", method: "upi", created_at: Math.floor(Date.now() / 1000), notes: order.notes, email: "x@example.com", ...over }; rz.payments.set(id, p); return p; };

let pass = 0, fail = 0;
function check(ok: unknown, label: string) { if (ok) { pass++; console.log("PASS", label); } else { fail++; console.log("FAIL", label); } }
const BP = "ai-business-automation-blueprint";
const KEY = env.PXS_TEST_ACCESS_KEY;
const buyer = { name: "Test Buyer", email: "buyer@example.com" };

// ---------------------------------------------------------------- scenarios
// Live sales are off for the Blueprint
let r = await call({ action: "create", slug: BP, ...buyer });
check(r.status === 400 && /not on sale/.test(r.body.error), "live Blueprint checkout refused while sales are disabled");
r = await call({ action: "create", slug: BP, mode: "test", ...buyer });
check(r.status === 403, "test checkout without access key refused");
r = await call({ action: "create", slug: BP, mode: "test", test_key: "wrong-wrong-wrong-wrong-wrong", ...buyer });
check(r.status === 403, "test checkout with wrong access key refused");

// Test order: server price, test keys, no phone needed
r = await call({ action: "create", slug: BP, mode: "test", test_key: KEY, ...buyer, amount: 100, price: 1, file_key: "../../etc" });
const s1 = r.body;
check(r.status === 200 && s1.amount === 49900 && s1.currency === "INR" && s1.key_id.startsWith("rzp_test_") && s1.test_mode === true, "test order created at server price ₹499 with TEST key (browser price ignored)");
check(rz.orders.get(s1.razorpay_order_id).key.startsWith("rzp_test_") && rz.orders.get(s1.razorpay_order_id).notes.product_code === "prodx-ai-business-automation-blueprint", "Razorpay order made with TEST key and product code");
check(/^PXS-TEST-/.test(s1.order_no), "test order number in its own series");
const [o1] = await sql`select payment_env, total_paise, phone from pxs_orders where id = ${s1.order_id}`;
check(o1.payment_env === "test" && o1.total_paise === 49900 && o1.phone === null, "order stored as test, ₹499, phone optional");

// Signature checks
const ro1 = rz.orders.get(s1.razorpay_order_id);
pay("pay_T1", ro1);
r = await call({ action: "verify", razorpay_order_id: ro1.id, razorpay_payment_id: "pay_T1", razorpay_signature: "deadbeef" });
check(r.status === 400, "invalid signature rejected");
r = await call({ action: "verify", razorpay_order_id: ro1.id, razorpay_payment_id: "pay_T1", razorpay_signature: await hmac(env.RAZORPAY_KEY_SECRET, `${ro1.id}|pay_T1`) });
check(r.status === 400, "test order cannot be confirmed with the LIVE secret");
// Authorized but not captured -> pending, not paid
rz.payments.get("pay_T1").status = "authorized";
r = await call({ action: "verify", razorpay_order_id: ro1.id, razorpay_payment_id: "pay_T1", razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${ro1.id}|pay_T1`) });
check(r.status === 200 && r.body.pending === true, "authorized (not captured) payment stays pending");
check((await sql`select status from pxs_orders where id = ${s1.order_id}`)[0].status === "pending", "order not paid before capture");
// Wrong amount -> rejected
rz.payments.get("pay_T1").status = "captured"; rz.payments.get("pay_T1").amount = 100;
r = await call({ action: "verify", razorpay_order_id: ro1.id, razorpay_payment_id: "pay_T1", razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${ro1.id}|pay_T1`) });
check(r.status === 400, "payment for a different amount rejected");
rz.payments.get("pay_T1").amount = 49900;
// Payment from another order -> rejected
const s2 = (await call({ action: "create", slug: BP, mode: "test", test_key: KEY, ...buyer })).body;
r = await call({ action: "verify", razorpay_order_id: s2.razorpay_order_id, razorpay_payment_id: "pay_T1", razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${s2.razorpay_order_id}|pay_T1`) });
check(r.status === 400, "payment belonging to another order rejected");

// Captured -> paid, delivered, emailed once
r = await call({ action: "verify", razorpay_order_id: ro1.id, razorpay_payment_id: "pay_T1", razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${ro1.id}|pay_T1`) });
const v = r.body;
check(r.status === 200 && v.order_status === "paid" && /^PXS-TEST-INV-/.test(v.invoice_no) && v.test_mode === true, "captured test payment: order paid, test invoice");
check(v.delivery?.download_url?.startsWith("https://pay.prodxstore.com/blueprint/d/") && v.delivery.emailed === true, "download link on the Blueprint download page, email sent");
check(emails.length === 1 && emails[0].from === "ProdXStore <prodxstoresupport@gmail.com>" && emails[0].replyTo === "prodxstoresupport@gmail.com" && emails[0].to === buyer.email && emails[0].order === s1.order_no, "sent through Gmail from and replying to prodxstoresupport@gmail.com");
check(!/orders@prodxstore\.com/.test(emails[0].mime) && emails[0].html.includes(v.delivery.download_url) && emails[0].text.includes(v.delivery.download_url), "existing template kept: download link in HTML and text, no old sender");
check(emails.length === 1 && emails[0].subject.startsWith("[TEST ORDER]") && !/money-back/i.test(emails[0].html + emails[0].text) && /refund policy/i.test(emails[0].text), "one [TEST ORDER] email, no money-back claim");
// Duplicate webhooks
const capEvt = { event: "payment.captured", payload: { payment: { entity: rz.payments.get("pay_T1") } } };
check(await hook(capEvt, env.RAZORPAY_TEST_WEBHOOK_SECRET) === 200 && await hook(capEvt, env.RAZORPAY_TEST_WEBHOOK_SECRET) === 200, "duplicate test webhooks accepted");
check(emails.length === 1, "duplicate webhooks did not send a second email");
check((await sql`select count(*)::int n from pxs_transactions where razorpay_payment_id = 'pay_T1'`)[0].n === 1, "one transaction for the payment");
check(await hook(capEvt, "not-the-secret") === 401, "webhook with bad signature rejected");
// HQ never sees the test order
await sql`set role authenticated`; await sql`select set_config('test.uid','99999999-9999-9999-9999-999999999999', false)`;
const hq = await sql`select count(*)::int n from pxs_orders where payment_env = 'test'`;
await sql`reset role`;
check(hq[0].n === 0, "HQ (admin login) cannot see test orders");

// Download: signed URL for the Blueprint ZIP only
const token = v.delivery.download_url.split("/").pop();
r = await call({ action: "download_info", token });
check(r.body.paid === true && r.body.downloads_left === 5, "download page info");
r = await call({ action: "download", token });
check(r.status === 200 && r.body.url.includes("/storage/v1/object/sign/pxd-products/ai-business-automation-blueprint/v1.0/ProdX_Digital_AI_Business_Automation_Blueprint_v1.0.zip"), "authorized download gives a short-lived signed URL for the Blueprint ZIP");
r = await call({ action: "download", token: "0".repeat(48) });
check(r.status === 410, "unknown download token rejected");
const vaultTok = "a".repeat(48);
await sql`update pxs_downloads set token = ${vaultTok} where token = 'vaulttoken'`;
r = await call({ action: "download", token: vaultTok });
check(r.status === 503 && !JSON.stringify(r.body).includes("pxd-products"), "another product's token never reaches the Blueprint ZIP (R2 product behaves as before)");

// Failed and cancelled
const s3 = (await call({ action: "create", slug: BP, mode: "test", test_key: KEY, ...buyer })).body;
const ro3 = rz.orders.get(s3.razorpay_order_id);
check(await hook({ event: "payment.failed", payload: { payment: { entity: pay("pay_F1", ro3, { status: "failed" }) } } }, env.RAZORPAY_TEST_WEBHOOK_SECRET) === 200, "failed payment webhook accepted");
check((await sql`select t.status ts, o.status os from pxs_transactions t join pxs_orders o on o.id = t.order_id where t.razorpay_order_id = ${ro3.id}`)[0].ts === "failed", "failed payment recorded, order not paid");
check((await sql`select status from pxs_orders where id = ${s2.order_id}`)[0].status === "pending" && !(await sql`select 1 from pxs_downloads where order_id = ${s2.order_id}`).length, "cancelled (never paid) order: no access");

// Test events can't touch live rows; test payments are never imported
const live = (await call({ action: "create", slug: "mega-ai-prompt-vault", name: "L", email: "l@example.com", phone: "9876543210" })).body;
check(live.key_id === env.RAZORPAY_KEY_ID && live.amount === 39900 && !live.test_mode, "existing live product: unchanged live order with LIVE key");
const rol = rz.orders.get(live.razorpay_order_id);
await hook({ event: "payment.captured", payload: { payment: { entity: pay("pay_X1", rol) } } }, env.RAZORPAY_TEST_WEBHOOK_SECRET);
check((await sql`select status from pxs_transactions where razorpay_order_id = ${rol.id}`)[0].status === "created", "test-signed event cannot mark a live order paid");
await hook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_IMP_T", amount: 100, currency: "INR", status: "captured", created_at: 1, notes: {} } } } }, env.RAZORPAY_TEST_WEBHOOK_SECRET);
check(!(await sql`select 1 from pxs_transactions where razorpay_payment_id = 'pay_IMP_T'`).length, "test payments outside checkout are not imported");
// Live regression: legacy confirmation (signature) still works even if the payment lookup fails
r = await call({ action: "create", slug: "mega-ai-prompt-vault", name: "L", email: "l@example.com" });
check(r.status === 400 && /phone/.test(r.body.error), "existing product still requires phone");
rz.failFetch = true;
r = await call({ action: "verify", razorpay_order_id: rol.id, razorpay_payment_id: "pay_X1", razorpay_signature: await hmac(env.RAZORPAY_KEY_SECRET, `${rol.id}|pay_X1`) });
rz.failFetch = false;
check(r.status === 200 && r.body.order_status === "paid" && /^PXS-INV-/.test(r.body.invoice_no), "existing live product: verify unchanged (live invoice series)");
await hook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_IMP_L", amount: 49900, currency: "INR", status: "captured", created_at: 1, notes: {}, description: "Old link" } } } }, env.RAZORPAY_WEBHOOK_SECRET);
check((await sql`select payment_env, kind from pxs_transactions where razorpay_payment_id = 'pay_IMP_L'`)[0]?.kind === "imported", "live payments outside checkout still imported");

// Full refund revokes the download
check(await hook({ event: "refund.processed", payload: { refund: { entity: { payment_id: "pay_T1", amount: 49900 } } } }, env.RAZORPAY_TEST_WEBHOOK_SECRET) === 200, "refund webhook accepted");
r = await call({ action: "download", token });
check(r.status === 410 && /refunded/.test(r.body.error), "refunded order: download revoked");


// ---------------------------------------------------------------- Gmail delivery: success and failure
let gseq = 0;
async function buyTest(email = buyer.email, name = buyer.name) {
  const s = (await call({ action: "create", slug: BP, mode: "test", test_key: KEY, name, email })).body;
  const ro = rz.orders.get(s.razorpay_order_id); const pid = `pay_G${++gseq}`; pay(pid, ro);
  const r = await call({ action: "verify", razorpay_order_id: ro.id, razorpay_payment_id: pid, razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${ro.id}|${pid}`) });
  const [o] = await sql`select status, email_status, email_error from pxs_orders where id = ${s.order_id}`;
  return { s, ro, pid, r, o };
}
check(gm.tokenCalls === 1, "access token fetched once and reused (cached until near expiry)");

// Transient Gmail error (503) is retried and succeeds: one email, order paid
let before = emails.length, calls = gm.sendCalls;
gm.failSends.push(503);
let b = await buyTest();
check(b.r.body.order_status === "paid" && b.r.body.delivery.emailed === true && b.o.email_status === "sent" && emails.length === before + 1 && gm.sendCalls - calls === 2, "Gmail 503 retried once, then one email sent");

// Expired access token (401) -> refreshed once and resent
before = emails.length; const tokensBefore = gm.tokenCalls;
gm.expire = gm.issued[gm.issued.length - 1];
b = await buyTest();
check(b.o.email_status === "sent" && emails.length === before + 1 && gm.tokenCalls === tokensBefore + 1, "expired access token refreshed automatically, email sent");
gm.expire = "";

// Gmail keeps failing (5xx): bounded retries, payment and download unaffected
before = emails.length; calls = gm.sendCalls;
gm.failSends.push(500, 502, 503, 503);
b = await buyTest();
check(gm.sendCalls - calls === 3 && emails.length === before, "persistent 5xx: stops after 3 attempts");
check(b.r.status === 200 && b.r.body.order_status === "paid" && b.r.body.delivery?.download_url && b.r.body.delivery.emailed === false, "email failure does not affect the payment or the download link");
check(b.o.email_status === "failed" && /^gmail_50\d/.test(b.o.email_error ?? ""), "failure recorded on the order (email_status failed, error code)");
const failedTok = b.r.body.delivery.download_url.split("/").pop();
check((await call({ action: "download", token: failedTok })).status === 200, "download still works after an email failure");
gm.failSends.length = 0;
// The duplicate webhook for that payment retries the failed email exactly once
before = emails.length;
const ev = { event: "payment.captured", payload: { payment: { entity: rz.payments.get(b.pid) } } };
await hook(ev, env.RAZORPAY_TEST_WEBHOOK_SECRET); await hook(ev, env.RAZORPAY_TEST_WEBHOOK_SECRET);
check(emails.length === before + 1 && (await sql`select email_status from pxs_orders where id = ${b.s.order_id}`)[0].email_status === "sent", "webhook redelivery resends a failed email once, then never again");

// Daily sending limit: not retried
calls = gm.sendCalls; gm.failSends.push([429, "dailyLimitExceeded"]);
b = await buyTest();
check(gm.sendCalls - calls === 1 && b.o.email_status === "failed" && /dailyLimitExceeded/.test(b.o.email_error ?? ""), "daily sending limit: no retry, recorded as failed");
gm.failSends.length = 0;

// Revoked or expired refresh token (invalid_grant): no send, recorded, payment fine
gmailMod.resetTokenCache(); gm.tokenError = "invalid_grant"; calls = gm.sendCalls;
b = await buyTest();
check(gm.sendCalls === calls && b.o.status === "paid" && b.o.email_status === "failed" && /token_invalid_grant/.test(b.o.email_error ?? ""), "revoked refresh token: recorded as token_invalid_grant, order still paid");
gm.tokenError = "";

// Not configured: nothing is sent, nothing else used instead
Deno.env.delete("GMAIL_REFRESH_TOKEN"); calls = gm.sendCalls;
b = await buyTest();
check(b.o.email_status === "not_configured" && gm.sendCalls === calls && b.r.body.delivery.emailed === false, "Gmail not configured: email_status not_configured, no other sender used");
Deno.env.set("GMAIL_REFRESH_TOKEN", env.GMAIL_REFRESH_TOKEN);

// A different sender is refused (no silent fallback)
Deno.env.set("GMAIL_SENDER", "someone-else@gmail.com"); calls = gm.sendCalls;
b = await buyTest();
check(gm.sendCalls === calls && b.o.email_status === "failed" && /sender_not_approved/.test(b.o.email_error ?? ""), "unapproved sender refused, nothing sent");
Deno.env.delete("GMAIL_SENDER");

// Header injection in the buyer's details cannot add recipients or headers
before = emails.length;
b = await buyTest("evil@example.com", "Eve\r\nBcc: victim@example.com\r\nSubject: hi");
check(b.o.email_status === "sent" && emails.length === before + 1 && emails[before].to === "evil@example.com" && !/^Bcc:/mi.test(emails[before].mime) && emails[before].subject.startsWith("[TEST ORDER]"), "CR/LF in the buyer's name cannot add recipients or headers");

// Owner email check: key required, recipient fixed to the support inbox
r = await call({ action: "email_test", test_key: "wrong-wrong-wrong-wrong-wrong" });
check(r.status === 403, "email_test refused without the test access key");
r = await call({ action: "email_test", test_key: KEY });
check(r.status === 200 && r.body.status.ready === true && r.body.status.refresh_token_present === true && !JSON.stringify(r.body).includes(env.GMAIL_CLIENT_SECRET), "email_test status: booleans only");
before = emails.length;
r = await call({ action: "email_test", test_key: KEY, send: true, to: "customer@example.com" });
check(r.status === 200 && r.body.ok === true && emails.length === before + 1 && emails[before].to === "prodxstoresupport@gmail.com" && emails[before].subject.startsWith("[TEST]"), "email_test sends only to the support inbox (request 'to' ignored)");

// Nothing sensitive in the logs
const logText = logs.join("\n");
check(logs.some((l) => l.includes("pxs_email_failed")) && ![env.GMAIL_CLIENT_SECRET, env.GMAIL_REFRESH_TOKEN, "ya29.local", buyer.email, "evil@example.com"].some((x) => logText.includes(x)), "failure logs carry codes only: no secrets, tokens or customer addresses");
console.error = realError;
console.log(`\n${pass} passed, ${fail} failed`);
await sql.end();
Deno.exit(fail ? 1 : 0);

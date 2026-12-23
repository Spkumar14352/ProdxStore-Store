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
      // Like PostgREST: a scalar function returns its value, not a row.
      const fname = path.slice(4);
      if (rows.length === 1 && Object.keys(rows[0]).length === 1 && fname in rows[0]) return Response.json(rows[0][fname]);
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
    const p = decodeURIComponent(u.pathname.replace("/storage/v1/object/sign/", "")); // Supabase returns the raw object name; storage-js encodeURI()s it once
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

// ---------------------------------------------------------------- Order bump: Business Communication Template Kit
const KIT = "business-communication-template-kit";
const KIT_PATH = "business-communication-template-kit/V 1.0/ProdX_Digital_Business_Communication_Template_Kit_v1.0.zip";
const BP_PATH = "ai-business-automation-blueprint/v1.0/ProdX_Digital_AI_Business_Automation_Blueprint_v1.0.zip";
const T = { mode: "test", test_key: KEY };
let bseq = 0;
async function payAndVerify(s: any, over: Record<string, unknown> = {}) {
  const ro = rz.orders.get(s.razorpay_order_id); const pid = `pay_B${++bseq}`; pay(pid, ro, over);
  const r = await call({ action: "verify", razorpay_order_id: ro.id, razorpay_payment_id: pid, razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${ro.id}|${pid}`) });
  return { ro, pid, r };
}
const refundEvt = (id: string, payment_id: string, amount: number) => ({ event: "refund.processed", payload: { refund: { entity: { id, payment_id, amount } } } });

// Configuration: offer off for live, on for test; product hidden and not sellable on its own
const [cfg] = await sql`select o.live_enabled, o.test_enabled, o.price_paise, p.sales_enabled, p.show_in_store, p.price_paise kit_price from pxs_offers o join pxs_products p on p.id = o.offer_product_id where o.code = 'blueprint-template-kit-bump'`;
check(cfg.live_enabled === false && cfg.test_enabled === true && cfg.price_paise === 19900 && cfg.sales_enabled === false && cfg.show_in_store === false, "offer configured: live OFF, test ON, ₹199, Kit hidden and not sold on its own");

// Missing private asset: the offer is not shown and cannot be bought
r = await call({ action: "offers", slug: BP, ...T });
check(r.status === 200 && r.body.offers.length === 0, "Kit ZIP not in storage: no add-on offered");
const [offerRow] = await sql`select id from pxs_offers where code = 'blueprint-template-kit-bump'`;
const OFFER = offerRow.id;
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 });
check(r.status === 409 && r.body.code === "offer_unavailable" && !(await sql`select 1 from pxs_order_items`).length, "missing asset: purchase with the add-on refused, nothing created");

await sql`insert into storage.objects (bucket_id, name) values ('pxd-products', ${KIT_PATH})`;
r = await call({ action: "offers", slug: BP, ...T });
const offered = r.body.offers?.[0];
check(r.body.offers.length === 1 && offered.id === OFFER && offered.price_paise === 19900 && offered.title === "Add the Business Communication Template Kit for ₹199" && r.body.base_paise === 49900, "Kit in storage: add-on offered in TEST at ₹199 (base ₹499)");
check(!JSON.stringify(r.body).includes("pxd-products") && !JSON.stringify(r.body).includes(".zip"), "offer list exposes no bucket, path or file name");
r = await call({ action: "offers", slug: BP });
check(r.status === 200 && r.body.offers.length === 0, "live: no add-on offered");
r = await call({ action: "offers", slug: BP, mode: "test", test_key: "wrong-wrong-wrong-wrong-wrong" });
check(r.status === 403, "test offers need the test access key");

// Tampering and stale quotes
const n0 = (await sql`select count(*)::int n from pxs_orders`)[0].n;
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 1 }], expected_total_paise: 49901 });
check(r.status === 409 && r.body.code === "price_changed" && r.body.offers[0].price_paise === 19900, "tampered add-on price refused (409, current price returned)");
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 49900 });
check(r.status === 409 && r.body.code === "price_changed", "tampered/stale total refused");
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }] });
check(r.status === 409 && r.body.code === "price_changed", "missing quoted total refused");
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: crypto.randomUUID(), price_paise: 19900 }], expected_total_paise: 69800 });
check(r.status === 409 && r.body.code === "offer_unavailable", "unknown offer ID refused");
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }, { id: OFFER, price_paise: 19900 }], expected_total_paise: 89700 });
check(r.status === 400, "duplicate offer ID refused");
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: "../../etc", price_paise: 19900 }], expected_total_paise: 69800 });
check(r.status === 400, "malformed offer ID refused");
r = await call({ action: "create", slug: BP, ...T, ...buyer, offers: "kit" });
check(r.status === 400, "malformed offers field refused");
r = await call({ action: "create", slug: "mega-ai-prompt-vault", mode: "test", test_key: KEY, name: "L", email: "l@example.com", phone: "9876543210", offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 59800 });
check(r.status === 409 && r.body.code === "offer_unavailable", "add-on cannot be attached to another product");
check((await sql`select count(*)::int n from pxs_orders`)[0].n === n0, "no order created by any refused request");

// Bump selected: ₹698, one Razorpay order, item snapshots
const sb = (await call({ action: "create", slug: BP, ...T, ...buyer, amount: 1, total_paise: 1, offers: [{ id: OFFER, price_paise: 19900, product_id: "x" }], expected_total_paise: 69800 })).body;
check(sb.amount === 69800 && rz.orders.get(sb.razorpay_order_id).amount === 69800 && sb.test_mode === true && sb.key_id.startsWith("rzp_test_"), "bump selected: one Razorpay TEST order for ₹698 (69800 paise)");
const items = await sql`select i.kind, i.product_name, i.price_paise, i.status from pxs_order_items i join pxs_orders o on o.id = i.order_id where o.id = ${sb.order_id} order by kind`;
const [ob] = await sql`select total_paise, product_name, payment_env, status from pxs_orders where id = ${sb.order_id}`;
check(items.length === 2 && items[0].kind === "bump" && items[0].price_paise === 19900 && items[1].kind === "main" && items[1].price_paise === 49900 && ob.total_paise === 69800 && ob.payment_env === "test", "order ₹698 with item snapshots ₹499 + ₹199");
check(ob.product_name === "The AI Business Automation Blueprint + Business Communication Template Kit", "order name lists both products");
let threw = false; try { await sql`update pxs_order_items set price_paise = 1 where order_id = ${sb.order_id}`; } catch { threw = true; }
check(threw, "item price snapshot cannot be changed");
// Not paid yet: no entitlement
check(!(await sql`select 1 from pxs_downloads where order_id = ${sb.order_id}`).length, "no download before payment");
// Wrong amount (₹499 paid for a ₹698 order) refused
const roB = rz.orders.get(sb.razorpay_order_id);
pay("pay_BWRONG", roB, { amount: 49900 });
r = await call({ action: "verify", razorpay_order_id: roB.id, razorpay_payment_id: "pay_BWRONG", razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${roB.id}|pay_BWRONG`) });
check(r.status === 400 && (await sql`select status from pxs_orders where id = ${sb.order_id}`)[0].status === "pending", "₹499 payment cannot settle the ₹698 order");

before = emails.length;
const vb = await payAndVerify(sb);
const dl = vb.r.body.delivery;
check(vb.r.status === 200 && vb.r.body.order_status === "paid" && dl.downloads?.length === 2 && dl.downloads[0].product_name === "The AI Business Automation Blueprint" && dl.downloads[1].product_name === "Business Communication Template Kit", "paid: two labelled links (Blueprint, then Kit)");
check(dl.download_url === dl.downloads[0].download_url && dl.downloads.every((x: any) => x.download_url.startsWith("https://pay.prodxstore.com/blueprint/d/")) && new Set(dl.downloads.map((x: any) => x.download_url)).size === 2, "separate private links on the download page");
const mail = emails[before];
check(emails.length === before + 1 && mail.subject.startsWith("[TEST ORDER]") && dl.downloads.every((x: any) => mail.html.includes(x.download_url) && mail.text.includes(x.download_url)) && /Business Communication Template Kit/.test(mail.text) && /₹698/.test(mail.text), "one email with both labelled links and ₹698 paid");
const [tokBP, tokKit] = dl.downloads.map((x: any) => x.download_url.split("/").pop());
r = await call({ action: "download", token: tokBP });
check(r.status === 200 && r.body.url.includes(BP_PATH), "Blueprint link -> Blueprint ZIP");
r = await call({ action: "download", token: tokKit });
check(r.status === 200 && decodeURIComponent(r.body.url).includes(KIT_PATH) && !r.body.url.includes("ai-business-automation-blueprint"), "Kit link -> Kit ZIP only");
r = await call({ action: "download_info", token: tokKit });
check(r.body.product_name === "Business Communication Template Kit" && r.body.paid === true && r.body.downloads_left === 4, "Kit download page names the Kit");
// Duplicate callbacks / webhooks: no new links, no second email
const capB = { event: "payment.captured", payload: { payment: { entity: rz.payments.get(vb.pid) } } };
await hook(capB, env.RAZORPAY_TEST_WEBHOOK_SECRET); await hook(capB, env.RAZORPAY_TEST_WEBHOOK_SECRET);
r = await call({ action: "verify", razorpay_order_id: vb.ro.id, razorpay_payment_id: vb.pid, razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${vb.ro.id}|${vb.pid}`) });
check(emails.length === before + 1 && (await sql`select count(*)::int n from pxs_downloads where order_id = ${sb.order_id}`)[0].n === 2 && r.body.delivery.downloads.map((x: any) => x.download_url).join() === dl.downloads.map((x: any) => x.download_url).join(), "duplicate webhooks and repeated verify: same 2 links, one email");

// Bump not selected (or un-ticked before paying): ₹499, exactly the old path
const sn = (await call({ action: "create", slug: BP, ...T, ...buyer })).body;
check(sn.amount === 49900 && !(await sql`select 1 from pxs_order_items where order_id = ${sn.order_id}`).length, "base only: ₹499, no add-on items (old path)");
const vn = await payAndVerify(sn);
check(vn.r.body.order_status === "paid" && vn.r.body.delivery.downloads.length === 1 && vn.r.body.delivery.downloads[0].product_name === "The AI Business Automation Blueprint" && (await sql`select count(*)::int n from pxs_downloads where order_id = ${sn.order_id}`)[0].n === 1, "base only: one Blueprint link, no Kit entitlement");
check(!emails[emails.length - 1].text.includes("Template Kit"), "base-only email does not mention the Kit");

// Failed payment on a bump order: nothing delivered
const sf = (await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 })).body;
await hook({ event: "payment.failed", payload: { payment: { entity: pay("pay_BF", rz.orders.get(sf.razorpay_order_id), { status: "failed" }) } } }, env.RAZORPAY_TEST_WEBHOOK_SECRET);
check((await sql`select status from pxs_orders where id = ${sf.order_id}`)[0].status === "pending" && !(await sql`select 1 from pxs_downloads where order_id = ${sf.order_id}`).length, "failed bump payment: no entitlements");

// Partial refund of the Kit price: only the Kit is revoked (idempotent)
check(await hook(refundEvt("rfnd_K1", vb.pid, 19900), env.RAZORPAY_TEST_WEBHOOK_SECRET) === 200, "₹199 refund webhook accepted");
await hook(refundEvt("rfnd_K1", vb.pid, 19900), env.RAZORPAY_TEST_WEBHOOK_SECRET);
r = await call({ action: "download", token: tokKit });
const r2 = await call({ action: "download", token: tokBP });
check(r.status === 410 && /refunded/.test(r.body.error) && r2.status === 200, "₹199 refund: Kit revoked, Blueprint still downloads");
check((await sql`select count(*)::int n from pxs_refunds where razorpay_refund_id = 'rfnd_K1'`)[0].n === 1 && (await sql`select status from pxs_transactions where razorpay_payment_id = ${vb.pid}`)[0].status === "success", "refund recorded once; payment still counted (history kept)");
check((await call({ action: "download_info", token: tokKit })).body.paid === false, "Kit download page shows refunded");
// Rest refunded later: everything revoked
await hook(refundEvt("rfnd_K2", vb.pid, 49900), env.RAZORPAY_TEST_WEBHOOK_SECRET);
r = await call({ action: "download", token: tokBP });
check(r.status === 410 && (await sql`select status from pxs_transactions where razorpay_payment_id = ${vb.pid}`)[0].status === "refunded", "remaining ₹499 refunded: payment refunded, Blueprint revoked too");

// Full refund at once; and an odd partial amount goes to review without removing access
const sF = (await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 })).body;
const vF = await payAndVerify(sF);
await hook(refundEvt("rfnd_F1", vF.pid, 69800), env.RAZORPAY_TEST_WEBHOOK_SECRET);
check((await Promise.all(vF.r.body.delivery.downloads.map((x: any) => call({ action: "download", token: x.download_url.split("/").pop() })))).every((x) => x.status === 410), "full ₹698 refund: both products revoked");
const sR = (await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 })).body;
const vR = await payAndVerify(sR);
await hook(refundEvt("rfnd_R1", vR.pid, 10000), env.RAZORPAY_TEST_WEBHOOK_SECRET);
check((await sql`select outcome from pxs_refunds where razorpay_refund_id = 'rfnd_R1'`)[0].outcome === "review" && (await Promise.all(vR.r.body.delivery.downloads.map((x: any) => call({ action: "download", token: x.download_url.split("/").pop() })))).every((x) => x.status === 200), "₹100 partial refund: recorded for review, no access removed");
check(logs.some((l) => l.includes("pxs_refund_review")), "review refund logged (refund id only)");

// Offer switched off for test: not shown, not buyable
await sql`update pxs_offers set test_enabled = false`;
r = await call({ action: "offers", slug: BP, ...T });
const rOff = await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 });
check(r.body.offers.length === 0 && rOff.status === 409, "disabled offer: not shown, purchase refused");
await sql`update pxs_offers set test_enabled = true`;

// Live: product on sale but the offer is live-OFF -> base checkout unchanged, add-on refused
await sql`update pxs_products set sales_enabled = true where slug = ${BP}`;
r = await call({ action: "offers", slug: BP });
const rl = await call({ action: "create", slug: BP, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 });
const rb = await call({ action: "create", slug: BP, ...buyer });
check(r.body.offers.length === 0 && rl.status === 409 && rb.status === 200 && rb.body.amount === 49900 && rb.body.key_id === env.RAZORPAY_KEY_ID && !rb.body.test_mode, "live: no add-on, add-on refused, base ₹499 live checkout unchanged");
await sql`update pxs_products set sales_enabled = false where slug = ${BP}`;
// Kit cannot be bought on its own in live
r = await call({ action: "create", slug: KIT, ...buyer });
check(r.status === 400 && /not on sale/.test(r.body.error), "Kit alone: live checkout refused");

// Who can read the new tables
await sql`set role anon`;
let anonRead = 0; for (const t of ["pxs_offers", "pxs_order_items", "pxs_refunds"]) { try { anonRead += (await sql.unsafe(`select count(*)::int n from ${t}`))[0].n; anonRead += 1000; } catch { /* refused */ } }
await sql`reset role`;
check(anonRead === 0, "anon cannot read offers, order items or refunds");
await sql`set role authenticated`; await sql`select set_config('test.uid','99999999-9999-9999-9999-999999999999', false)`;
const hqItems = (await sql`select count(*)::int n from pxs_order_items`)[0].n;
await sql`reset role`;
check(hqItems === 0, "HQ (admin) sees no TEST order items");
let anonRpc = false; await sql`set role anon`; try { await sql`select * from pxs_offer_quote(${BP}, 'test')`; anonRpc = true; } catch { /* refused */ } try { await sql`select pxs_apply_item_refund('x','y',1,'test')`; anonRpc = true; } catch { /* refused */ } await sql`reset role`;
check(!anonRpc, "anon cannot call the quote or refund functions");

// ---------------------------------------------------------------- Attribution and Purchase facts (23 Dec)
{
  const att = { utm_source: "facebook", utm_medium: "paid_social", utm_campaign: "bp_launch<script>", utm_content: "ad1", utm_term: "x".repeat(300), fbclid: "IwAR123", evil: "1" };
  const sA = (await call({ action: "create", slug: BP, ...T, ...buyer, attribution: att, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 })).body;
  const nA = rz.orders.get(sA.razorpay_order_id).notes;
  check(nA.utm_source === "facebook" && nA.utm_medium === "paid_social" && nA.utm_campaign === "bp_launchscript" && nA.utm_content === "ad1" && nA.utm_term.length === 100 && !("fbclid" in nA) && !("evil" in nA) && nA.order_no === sA.order_no && Object.keys(nA).length <= 15,
    "UTM saved in Razorpay notes: sanitised, capped, only utm_* keys");
  const vA = await payAndVerify(sA);
  check(vA.r.body.order_status === "paid" && vA.r.body.test_mode === true && vA.r.body.purchase === null, "test purchase: no Purchase facts returned (excluded from tracking)");
  const sN = (await call({ action: "create", slug: BP, ...T, ...buyer, attribution: "nope", expected_total_paise: 49900 })).body;
  check(!Object.keys(rz.orders.get(sN.razorpay_order_id).notes).some((k) => k.startsWith("utm_")), "bad attribution value ignored, order still created");

  // Live (keys from the live secrets): Purchase facts only after the payment is verified and the order is paid
  await sql`update pxs_products set sales_enabled = true where slug = ${BP}`;
  await sql`update pxs_offers set live_enabled = true where code = 'blueprint-template-kit-bump'`;
  const liveVerify = async (s: any, pid: string) => { const ro = rz.orders.get(s.razorpay_order_id); pay(pid, ro); return (await call({ action: "verify", razorpay_order_id: ro.id, razorpay_payment_id: pid, razorpay_signature: await hmac(env.RAZORPAY_KEY_SECRET, `${ro.id}|${pid}`) })).body; };
  const sL = (await call({ action: "create", slug: BP, ...buyer, attribution: { utm_source: "instagram" }, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 })).body;
  check(sL.amount === 69800 && rz.orders.get(sL.razorpay_order_id).notes.utm_source === "instagram", "live ₹698 order carries utm_source");
  const badSig = await call({ action: "verify", razorpay_order_id: sL.razorpay_order_id, razorpay_payment_id: "pay_LX", razorpay_signature: "00" });
  check(badSig.status === 400 && !badSig.body.purchase, "unverified payment: refused, no Purchase facts");
  const vL = await liveVerify(sL, "pay_LIVE698");
  const ids = (vL.purchase?.contents ?? []).map((c: any) => c.id).sort().join();
  check(vL.order_status === "paid" && vL.test_mode === false && vL.purchase?.event_id === `purchase_${sL.order_no}` && vL.purchase.value_paise === 69800 && vL.purchase.currency === "INR" && ids === [BP, KIT].sort().join(), "live ₹698: Purchase facts (value 69800, Blueprint + Kit, event id = order no)");
  const vL2 = (await call({ action: "verify", razorpay_order_id: sL.razorpay_order_id, razorpay_payment_id: "pay_LIVE698", razorpay_signature: await hmac(env.RAZORPAY_KEY_SECRET, `${sL.razorpay_order_id}|pay_LIVE698`) })).body;
  check(vL2.purchase?.event_id === vL.purchase.event_id && vL2.already_recorded === true, "repeat verify: same Purchase event id (deduplicated)");
  const sB = (await call({ action: "create", slug: BP, ...buyer, expected_total_paise: 49900 })).body;
  const vB = await liveVerify(sB, "pay_LIVE499");
  check(vB.purchase?.value_paise === 49900 && vB.purchase.contents.length === 1 && vB.purchase.contents[0].id === BP, "live ₹499: Purchase facts (value 49900, Blueprint only)");
  await sql`update pxs_offers set live_enabled = false where code = 'blueprint-template-kit-bump'`;
  await sql`update pxs_products set sales_enabled = false where slug = ${BP}`;
}

// ---------------------------------------------------------------- Checkout reliability (23 Dec)
// Backend quote: name, base price and add-ons come from the server
r = await call({ action: "offers", slug: BP, ...T });
check(r.body.name === "The AI Business Automation Blueprint" && r.body.base_paise === 49900 && r.body.currency === "INR" && r.body.sales_open === true && r.body.offers.length === 1, "quote: name, base price, currency and add-on from the backend");
r = await call({ action: "offers", slug: BP });
check(r.body.sales_open === false && r.body.offers.length === 0 && r.body.base_paise === 49900, "quote (live, Blueprint off in this run): sales closed, no add-on");

// Stale base price: the page showed ₹399 but the price is ₹499 -> confirm again, nothing created
const nStale = (await sql`select count(*)::int n from pxs_orders`)[0].n;
r = await call({ action: "create", slug: BP, ...T, ...buyer, expected_total_paise: 39900 });
check(r.status === 409 && r.body.code === "price_changed" && r.body.base_paise === 49900 && (await sql`select count(*)::int n from pxs_orders`)[0].n === nStale, "stale base price refused (409), current ₹499 returned, no order");
r = await call({ action: "create", slug: BP, ...T, ...buyer, expected_total_paise: 49900 });
check(r.status === 200 && r.body.amount === 49900, "matching base total accepted (₹499)");

// Partial fulfillment: the Kit file disappears after the order is placed
const sP = (await call({ action: "create", slug: BP, ...T, ...buyer, offers: [{ id: OFFER, price_paise: 19900 }], expected_total_paise: 69800 })).body;
await sql`delete from storage.objects where name = ${KIT_PATH}`;
before = emails.length;
const vP = await payAndVerify(sP);
const dP = vP.r.body.delivery;
const itP = await sql`select kind, fulfillment_status, fulfillment_error, delivery_attempts from pxs_order_items where order_id = ${sP.order_id} order by kind`;
check(vP.r.body.order_status === "paid" && dP.complete === false && dP.downloads.length === 1 && dP.downloads[0].slug === BP && dP.pending.join() === "Business Communication Template Kit", "Kit file missing: Blueprint delivered, Kit pending, complete=false");
check(itP[0].kind === "bump" && itP[0].fulfillment_status === "failed" && itP[0].fulfillment_error === "file_unavailable" && itP[1].fulfillment_status === "delivered", "item status: Blueprint delivered, Kit failed (file_unavailable)");
check(!(await sql`select 1 from pxs_downloads d join pxs_products p on p.id = d.product_id where d.order_id = ${sP.order_id} and p.slug = ${KIT}`).length, "no Kit link issued for a missing file");
const [oP] = await sql`select email_status, email_error from pxs_orders where id = ${sP.order_id}`;
check(emails.length === before + 1 && oP.email_status === "partial" && /Still being prepared: Business Communication Template Kit/.test(emails[before].text) && emails[before].text.includes(dP.downloads[0].download_url), "partial email: Blueprint link + 'still being prepared' note; status partial");
// Retry while still missing: no new email, Blueprint link unchanged
const bpTok = dP.downloads[0].download_url;
r = await call({ action: "verify", razorpay_order_id: vP.ro.id, razorpay_payment_id: vP.pid, razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${vP.ro.id}|${vP.pid}`) });
check(emails.length === before + 1 && r.body.delivery.complete === false && r.body.delivery.downloads[0].download_url === bpTok, "retry while file still missing: same Blueprint link, no extra email");
// File restored -> retry delivers the Kit, keeps the Blueprint link, sends the complete email once
await sql`insert into storage.objects (bucket_id, name) values ('pxd-products', ${KIT_PATH})`;
r = await call({ action: "verify", razorpay_order_id: vP.ro.id, razorpay_payment_id: vP.pid, razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${vP.ro.id}|${vP.pid}`) });
const dP2 = r.body.delivery;
check(dP2.complete === true && dP2.downloads.length === 2 && dP2.downloads[0].download_url === bpTok && dP2.downloads[1].slug === KIT && dP2.pending.length === 0, "retry after the file is back: Kit delivered, Blueprint link kept, complete=true");
const [oP2] = await sql`select email_status from pxs_orders where id = ${sP.order_id}`;
check(emails.length === before + 2 && oP2.email_status === "sent" && emails[before + 1].text.includes(dP2.downloads[1].download_url) && !/Still being prepared/.test(emails[before + 1].text), "complete email sent once with both links; status sent");
await hook({ event: "payment.captured", payload: { payment: { entity: rz.payments.get(vP.pid) } } }, env.RAZORPAY_TEST_WEBHOOK_SECRET);
check(emails.length === before + 2 && (await sql`select count(*)::int n from pxs_downloads where order_id = ${sP.order_id}`)[0].n === 2, "duplicate webhook after completion: no extra email or link");
check((await sql`select fulfillment_status from pxs_order_items where order_id = ${sP.order_id} and kind = 'bump'`)[0].fulfillment_status === "delivered", "Kit item now delivered");

// Already-issued links are never taken away by a later file check
await sql`delete from storage.objects where name = ${KIT_PATH}`;
r = await call({ action: "verify", razorpay_order_id: vP.ro.id, razorpay_payment_id: vP.pid, razorpay_signature: await hmac(env.RAZORPAY_TEST_KEY_SECRET, `${vP.ro.id}|${vP.pid}`) });
check(r.body.delivery.complete === true && r.body.delivery.downloads.length === 2, "issued Kit link kept even if the file check fails later");
await sql`insert into storage.objects (bucket_id, name) values ('pxd-products', ${KIT_PATH})`;

// Old orders (no items) still use the single-link path and report complete
const sL = (await call({ action: "create", slug: BP, ...T, ...buyer })).body;
const vL = await payAndVerify(sL);
check(vL.r.body.delivery.complete === true && vL.r.body.delivery.downloads.length === 1 && !(await sql`select 1 from pxs_order_items where order_id = ${sL.order_id}`).length, "base-only order: single link, complete, no item rows");

// Nothing sensitive in the logs
const logText = logs.join("\n");
check(logs.some((l) => l.includes("pxs_email_failed")) && ![env.GMAIL_CLIENT_SECRET, env.GMAIL_REFRESH_TOKEN, "ya29.local", buyer.email, "evil@example.com"].some((x) => logText.includes(x)), "failure logs carry codes only: no secrets, tokens or customer addresses");
console.error = realError;
console.log(`\n${pass} passed, ${fail} failed`);
await sql.end();
Deno.exit(fail ? 1 : 0);

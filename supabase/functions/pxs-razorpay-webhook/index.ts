// Razorpay webhook -> pxs_transactions. Backup path in case the buyer closes the tab
// before the checkout page verifies the payment. Also records payments made outside
// the checkout page (old payment links, etc.) so the dashboard shows everything.
// When an order becomes fully paid it asks pxs-checkout to deliver it (download link + email).
// Secret needed in Supabase: RAZORPAY_WEBHOOK_SECRET (live). Optional: RAZORPAY_TEST_WEBHOOK_SECRET
// for the same URL added in Razorpay TEST mode. The secret that matches decides the environment:
// a test event can only touch test transactions, and test payments are never imported.
// Razorpay Dashboard > Webhooks: URL = https://<project>.supabase.co/functions/v1/pxs-razorpay-webhook
// Events: payment.captured, payment.failed, refund.processed
import { createClient } from "npm:@supabase/supabase-js@2";

const WEBHOOK_SECRET = Deno.env.get("RAZORPAY_WEBHOOK_SECRET") ?? "";
const TEST_WEBHOOK_SECRET = Deno.env.get("RAZORPAY_TEST_WEBHOOK_SECRET") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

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

// CreatorFlow AI subscriptions/credit packs share this Razorpay account and are already counted by
// CreatorFlow's own payment records (shown in HQ). Skip them here so revenue is never counted twice.
function isCreatorFlowPayment(pay: any) {
  const n = pay?.notes && !Array.isArray(pay.notes) ? pay.notes : {};
  return Boolean(n.user_id || n.plan_id || n.plan_code || n.pack_id || n.credits || pay?.subscription_id);
}

/** If the order is now fully paid, deliver it (idempotent: the email is only sent once). */
async function deliverIfPaid(orderId: string | null) {
  if (!orderId) return;
  const { data: o } = await db.from("pxs_orders").select("status").eq("id", orderId).maybeSingle();
  if (o?.status !== "paid") return;
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/pxs-checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
      body: JSON.stringify({ action: "deliver_internal", order_id: orderId }),
    });
    if (!res.ok) console.error("deliver_internal", res.status, await res.text());
  } catch (e) {
    console.error("deliver_internal", e); // the buyer still has the checkout page; HQ can resend
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!WEBHOOK_SECRET && !TEST_WEBHOOK_SECRET) return new Response("Webhook secret not configured", { status: 503 });

  const raw = await req.text();
  const sig = req.headers.get("x-razorpay-signature") ?? "";
  let env: "live" | "test";
  if (WEBHOOK_SECRET && safeEqual(await hmacHex(WEBHOOK_SECRET, raw), sig)) env = "live";
  else if (TEST_WEBHOOK_SECRET && safeEqual(await hmacHex(TEST_WEBHOOK_SECRET, raw), sig)) env = "test";
  else return new Response("Bad signature", { status: 401 });

  const evt = JSON.parse(raw);
  const pay = evt?.payload?.payment?.entity;
  try {
    if ((evt.event === "payment.captured" || evt.event === "payment.failed") && pay) {
      const status = evt.event === "payment.captured" ? "success" : "failed";
      const fields = {
        razorpay_payment_id: pay.id, method: pay.method, fee_paise: pay.fee ?? null, tax_paise: pay.tax ?? null,
        paid_at: new Date(pay.created_at * 1000).toISOString(), raw: pay,
      };

      // Already recorded as success? Make sure it was delivered, then stop (idempotent).
      const { data: done } = await db.from("pxs_transactions").select("id, order_id").eq("razorpay_payment_id", pay.id)
        .eq("status", "success").eq("payment_env", env).maybeSingle();
      if (done) {
        await deliverIfPaid(done.order_id);
        return new Response("ok");
      }

      // Payment started from our checkout page -> update that row
      const { data: tx } = pay.order_id
        ? await db.from("pxs_transactions").select("id, status, order_id, amount_paise, payment_env").eq("razorpay_order_id", pay.order_id).maybeSingle()
        : { data: null };

      if (tx && (tx.payment_env !== env || (status === "success" && pay.amount !== tx.amount_paise))) {
        // Wrong environment or amount: never mark it paid. Logged for review.
        console.error("webhook mismatch", { env, tx_env: tx.payment_env, order: pay.order_id });
      } else if (tx) {
        // Never downgrade a success to failed (UPI often fails once, then succeeds on retry)
        if (tx.status !== "success") {
          await db.from("pxs_transactions").update(
            status === "success" ? { ...fields, status } : { status: "failed", raw: pay },
          ).eq("id", tx.id);
        }
        if (status === "success") await deliverIfPaid(tx.order_id);
      } else if (env === "live" && status === "success" && !isCreatorFlowPayment(pay)) {
        // Payment made outside the checkout page (old link etc.)
        await db.from("pxs_transactions").upsert({
          ...fields, status, kind: "imported",
          product_name: pay.description || pay.notes?.product || "Razorpay payment",
          customer_name: pay.notes?.name ?? null,
          email: pay.email && pay.email !== "void@razorpay.com" ? pay.email : pay.notes?.email ?? null,
          phone: pay.contact ?? null, amount_paise: pay.amount, currency: pay.currency,
          razorpay_order_id: pay.order_id ?? null,
        }, { onConflict: "razorpay_payment_id" });
      }
    }

    if (evt.event === "refund.processed") {
      const refund = evt?.payload?.refund?.entity;
      if (refund?.payment_id) {
        // Orders with add-ons: per-item refund rules (pxs_apply_item_refund, idempotent per refund id).
        // A refund equal to one add-on's price removes only that add-on; a full refund removes everything;
        // any other partial amount is recorded for manual review and removes nothing.
        const { data: tx } = await db.from("pxs_transactions").select("order_id").eq("razorpay_payment_id", refund.payment_id)
          .eq("payment_env", env).maybeSingle();
        const { data: bump } = tx?.order_id
          ? await db.from("pxs_order_items").select("id").eq("order_id", tx.order_id).eq("kind", "bump").limit(1).maybeSingle()
          : { data: null };
        if (bump && refund.id && Number.isInteger(refund.amount)) {
          const { data: outcome, error } = await db.rpc("pxs_apply_item_refund", {
            p_refund_id: refund.id, p_payment_id: refund.payment_id, p_amount: refund.amount, p_env: env,
          });
          if (error) throw error;
          if (outcome === "review") console.error(JSON.stringify({ event: "pxs_refund_review", refund: refund.id }));
        } else {
          // Every other order: unchanged (any refund marks the payment refunded).
          await db.from("pxs_transactions").update({ status: "refunded" }).eq("razorpay_payment_id", refund.payment_id)
            .eq("payment_env", env);
        }
      }
    }
  } catch (e) {
    console.error(e);
    return new Response("error", { status: 500 }); // Razorpay will retry
  }
  return new Response("ok");
});

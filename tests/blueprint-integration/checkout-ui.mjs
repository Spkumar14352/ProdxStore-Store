// Checkout page (pay/blueprint.html) in Chromium against a mocked API.
// Run: node tests/blueprint-integration/checkout-ui.mjs   (needs playwright; screenshots go to /tmp/pxs-ui/)
import { chromium } from "/home/claude/ai-business-automation-blueprint/node_modules/playwright/index.mjs";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../pay");
const html = readFileSync(join(ROOT, "blueprint.html"), "utf8");
const OUT = "/tmp/pxs-ui"; if (!existsSync(OUT)) mkdirSync(OUT);
const OFFER = { id: "11111111-2222-3333-4444-555555555555", title: "Add the Business Communication Template Kit for ₹199", description: "60 editable drafts for sales emails, WhatsApp replies, customer support, payment reminders and onboarding. Includes PDF, Word and copy-ready text.", price_paise: 19900, product_name: "Business Communication Template Kit" };
const PRODUCT = { name: "The AI Business Automation Blueprint", tagline: "Practical AI workflows, reusable prompts and editable business resources for entrepreneurs and small businesses.", price_paise: 49900, currency: "INR", sales_enabled: true, is_active: true };
const results = [];
const ok = (c, l) => results.push((c ? "PASS " : "FAIL ") + l);

async function run(viewport, { offers = [OFFER], quoteBase = 49900, create, verify, assets = true, rzp = "open", track = null, path = "", consent = "", stub = false } = {}) {
  const b = await chromium.launch(); const page = await b.newPage({ viewport, deviceScaleFactor: 2 });
  if (stub) await page.addInitScript(() => { const n = function (...a) { n.queue.push(a); }; n.queue = []; n.loaded = true; n.version = "2.0"; window.fbq = n; window._fbq = n; });
  if (track) await page.addInitScript((t) => { window.__pxsTrack = t; }, track);
  if (consent) await page.context().addCookies([{ name: "pxs_consent", value: consent, url: "https://pay.local/" }]);
  let pixelLoads = 0;
  // Stand-in for Meta's script: does nothing, so every fbq() call stays in fbq.queue for the test to read.
  await page.route("https://connect.facebook.net/**", (r) => { pixelLoads++; return r.fulfill({ body: "", contentType: "text/javascript" }); });
  const sent = [];
  const rzpScript = rzp === "pay"
    ? "window.Razorpay=function(o){this.on=()=>{};this.open=()=>{window.__rzp=o;setTimeout(()=>o.handler({razorpay_order_id:'order_1',razorpay_payment_id:'pay_1',razorpay_signature:'sig'}),50)}};"
    : "window.Razorpay=function(o){this.on=()=>{};this.open=()=>{window.__rzp=o}};";
  await page.route("https://checkout.razorpay.com/**", (r) => r.fulfill({ body: rzpScript, contentType: "text/javascript" }));
  await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ body: "" }));
  await page.route("https://xjqbhktzhhivbpgnqwgm.supabase.co/rest/v1/**", (r) => r.fulfill({ json: [PRODUCT] }));
  await page.route("https://xjqbhktzhhivbpgnqwgm.supabase.co/functions/v1/pxs-checkout", async (r) => {
    const body = JSON.parse(r.request().postData()); sent.push(body);
    if (body.action === "offers") return r.fulfill({ json: { name: PRODUCT.name, base_paise: quoteBase, currency: "INR", sales_open: true, offers } });
    if (body.action === "create") return create ? create(body, r) : r.fulfill({ json: { key_id: "rzp_test_x", razorpay_order_id: "order_1", amount: body.expected_total_paise, currency: "INR", order_no: "PXS-1" } });
    if (body.action === "verify") return r.fulfill({ json: verify ? verify(sent.filter((x) => x.action === "verify").length) : {} });
    return r.fulfill({ status: 400, json: {} });
  });
  await page.route("https://pay.local/assets/**", (r) => {
    const f = join(ROOT, new URL(r.request().url()).pathname);
    return assets && existsSync(f) ? r.fulfill({ body: readFileSync(f), contentType: "image/webp" }) : r.fulfill({ status: 404, body: "" });
  });
  await page.route("https://pay.local/checkout/**", (r) => r.fulfill({ body: html, contentType: "text/html" }));
  await page.goto("https://pay.local/checkout/ai-business-automation-blueprint" + path);
  await page.waitForSelector("#payBtn");
  return { b, page, sent, pixelLoads: () => pixelLoads };
}
const fill = async (page) => { await page.fill("#name", "T"); await page.fill("#email", "t@example.com"); await page.check("#agree"); };
const loaded = (page, sel) => page.$eval(sel, (i) => i.complete && i.naturalWidth > 0 && !i.hidden);

// Desktop: images, defaults, totals, keyboard, payload
{
  const { b, page, sent } = await run({ width: 1280, height: 900 });
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  ok(await loaded(page, ".hero-shot img") && await loaded(page, ".kitimg"), "desktop: Blueprint bundle and Template Kit images load");
  ok(await page.$eval(".hero-shot [data-fallback]", (e) => e.hidden) && await page.$eval(".kitcover", (e) => e.hidden), "desktop: CSS fallbacks stay hidden when images load");
  ok((await page.getAttribute(".hero-shot img", "alt")).length > 20 && (await page.getAttribute(".kitimg", "alt")) === "", "hero image has alt text; add-on image is decorative (label carries the text)");
  const cb = page.locator("input[id^=bump_]");
  ok(await cb.count() === 1 && !(await cb.isChecked()), "add-on shown, not ticked by default");
  ok((await page.textContent(".tag-opt")) === "Optional add-on", "add-on labelled optional");
  ok((await page.locator("#payBtn").textContent()).includes("₹499") && (await page.textContent("#basePrice")) === "₹499", "₹499 before ticking (price from backend)");
  await cb.focus(); await page.keyboard.press("Space");
  ok(await cb.isChecked() && (await page.locator("#payBtn").textContent()).includes("₹698") && (await page.locator("#summary").textContent()).includes("Total (INR)₹698"), "keyboard Space ticks it: total ₹698");
  ok(await page.locator("#summary").getAttribute("aria-live") === "polite", "price change announced (aria-live)");
  await page.screenshot({ path: `${OUT}/desktop-checkout.png`, fullPage: true });
  await fill(page); await page.click("#payBtn"); await page.waitForFunction(() => window.__rzp);
  const c = sent.find((x) => x.action === "create");
  ok(c.offers.length === 1 && c.offers[0].id === OFFER.id && c.offers[0].price_paise === 19900 && c.expected_total_paise === 69800 && !("amount" in c), "sends only offer id, shown price and shown total");
  ok(await cb.isDisabled(), "add-on locked while the payment window is open");
  await page.evaluate(() => window.__rzp.modal.ondismiss());
  ok(!(await cb.isDisabled()) && (await page.textContent("#err")).includes("cancelled") && (await page.locator("#payBtn").textContent()).includes("₹698"), "payment cancelled: unlocked, still ₹698, 'not charged' message");
  await b.close();
}
// Unticked: base only, total still sent
{
  const { b, page, sent } = await run({ width: 1280, height: 900 });
  await fill(page); await page.click("#payBtn"); await page.waitForFunction(() => window.__rzp);
  const c = sent.find((x) => x.action === "create");
  ok(!("offers" in c) && c.expected_total_paise === 49900, "unticked: no add-on sent, shown total ₹499 sent");
  await b.close();
}
// Backend price wins over the cached product row
{
  const { b, page } = await run({ width: 1280, height: 900 }, { quoteBase: 59900 });
  ok((await page.textContent("#basePrice")) === "₹599" && (await page.locator("#payBtn").textContent()).includes("₹599"), "base price shown from the backend quote");
  await b.close();
}
// Images missing: CSS fallbacks shown, page still works
{
  const { b, page } = await run({ width: 1280, height: 900 }, { assets: false });
  await page.waitForTimeout(300);
  ok(!(await page.$eval(".hero-shot [data-fallback]", (e) => e.hidden)) && !(await page.$eval(".kitcover", (e) => e.hidden)) && await page.$eval(".hero-shot img", (e) => e.hidden), "images missing: CSS cover fallbacks shown");
  await b.close();
}
// No offer: no add-on UI
{
  const { b, page } = await run({ width: 1280, height: 900 }, { offers: [] });
  ok(await page.locator(".bump").count() === 0 && (await page.locator("#payBtn").textContent()) === "Pay ₹499 securely" && await page.locator("#summary").count() === 0, "offer off: no add-on, button unchanged");
  await b.close();
}
// Stale add-on price
{
  const { b, page } = await run({ width: 1280, height: 900 }, { create: (body, r) => r.fulfill({ status: 409, json: { error: "The price has changed. Please review the new total and confirm again.", code: "price_changed", base_paise: 49900, offers: [{ ...OFFER, price_paise: 24900, title: "Add the Business Communication Template Kit for ₹249" }] } }) });
  await page.check("input[id^=bump_]"); await fill(page); await page.click("#payBtn"); await page.waitForSelector("text=The price has changed");
  ok(!(await page.locator("input[id^=bump_]").isChecked()) && !(await page.locator("input[id^=bump_]").isDisabled()) && (await page.locator(".bump .bt").textContent()).includes("₹249") && !(await page.evaluate(() => !!window.__rzp)), "stale add-on price: no payment, add-on un-ticked and unlocked with the new price");
  await b.close();
}
// Stale base price
{
  const { b, page } = await run({ width: 1280, height: 900 }, { create: (body, r) => r.fulfill({ status: 409, json: { error: "The price has changed. Please review the new total and confirm again.", code: "price_changed", base_paise: 54900, offers: [OFFER] } }) });
  await fill(page); await page.click("#payBtn"); await page.waitForSelector("text=The price has changed");
  ok((await page.textContent("#basePrice")) === "₹549" && (await page.locator("#payBtn").textContent()).includes("₹549") && !(await page.evaluate(() => !!window.__rzp)), "stale base price: new ₹549 shown, payment not opened");
  await b.close();
}
// Success page: two products, thumbnails, separate buttons
const dl = (slug, name) => ({ product_name: name, slug, download_url: `https://pay.prodxstore.com/blueprint/d/${slug}` });
{
  const { b, page } = await run({ width: 1280, height: 900 }, { rzp: "pay", verify: () => ({ ok: true, order_no: "PXS-1", invoice_no: "PXS-INV-1", order_status: "paid", delivery: { complete: true, pending: [], emailed: true, email: "t@example.com", expires_at: "2026-12-30T00:00:00Z", max_downloads: 5, download_url: "x", downloads: [dl("ai-business-automation-blueprint", "The AI Business Automation Blueprint"), dl("business-communication-template-kit", "Business Communication Template Kit")] } }) });
  await page.check("input[id^=bump_]"); await fill(page); await page.click("#payBtn"); await page.waitForSelector(".item");
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  const items = await page.$$eval(".item", (els) => els.map((e) => ({ name: e.querySelector(".nm").textContent, img: e.querySelector("img").naturalWidth > 0, btn: e.querySelector("a.pay")?.getAttribute("aria-label") })));
  ok(items.length === 2 && items.every((i) => i.img) && items[0].btn === "Download The AI Business Automation Blueprint" && items[1].btn === "Download Business Communication Template Kit", "success: two products with thumbnails and separate download buttons");
  ok(await page.locator("#again").count() === 0 && !(await page.textContent(".card")).includes("being prepared"), "complete delivery: no 'being prepared' and no retry button");
  await page.screenshot({ path: `${OUT}/desktop-success.png`, fullPage: true });
  await b.close();
}
// Success page: partial delivery, then "Check again" completes it
{
  let calls = 0;
  const partial = { ok: true, order_no: "PXS-2", invoice_no: "PXS-INV-2", order_status: "paid", delivery: { complete: false, pending: ["Business Communication Template Kit"], emailed: true, email: "t@example.com", expires_at: "2026-12-30T00:00:00Z", max_downloads: 5, download_url: "x", downloads: [dl("ai-business-automation-blueprint", "The AI Business Automation Blueprint")] } };
  const full = { ...partial, delivery: { ...partial.delivery, complete: true, pending: [], downloads: [...partial.delivery.downloads, dl("business-communication-template-kit", "Business Communication Template Kit")] } };
  const { b, page } = await run({ width: 1280, height: 900 }, { rzp: "pay", verify: (n) => (calls = n, n === 1 ? partial : full) });
  await fill(page); await page.click("#payBtn"); await page.waitForSelector(".item");
  ok(await page.locator(".item.wait").count() === 1 && (await page.textContent(".item.wait")).includes("Being prepared") && await page.locator(".item a.pay").count() === 1 && (await page.textContent("[role=status]")).includes("You don't need to pay again"), "partial: Blueprint downloadable, Kit 'being prepared', not reported complete");
  await page.screenshot({ path: `${OUT}/desktop-partial.png`, fullPage: true });
  await page.click("#again"); await page.waitForFunction(() => document.querySelectorAll(".item a.pay").length === 2);
  ok(calls === 2 && await page.locator(".item.wait").count() === 0 && await page.locator("#again").count() === 0, "'Check again' re-verifies and shows the Kit once delivered");
  await b.close();
}
// Mobile
{
  const { b, page } = await run({ width: 375, height: 812 });
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.check("input[id^=bump_]");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  const tap = await page.$eval("#payBtn", (e) => e.getBoundingClientRect().height);
  const fs = await page.$eval(".bump .bd", (e) => parseFloat(getComputedStyle(e).fontSize));
  ok(!overflow && (await page.locator("#payBtn").textContent()).includes("₹698") && tap >= 44 && fs >= 13, "mobile 375px: no horizontal scroll, ₹698, 44px+ pay button, readable text");
  await page.screenshot({ path: `${OUT}/mobile-checkout.png`, fullPage: true });
  await page.locator(".bump").screenshot({ path: `${OUT}/mobile-addon.png` });
  await b.close();
}
// ---------------- Tracking: consent, events, attribution, exclusions ----------------
const TRK = { pixelId: "TESTPIXEL", hosts: ["pay.local"] };
const fbCalls = (page) => page.evaluate(() => (window.fbq && window.fbq.queue ? window.fbq.queue.map((a) => JSON.parse(JSON.stringify([...a]))) : []));
const named = (calls, n) => calls.filter((c) => c[1] === n);
const PURCHASE = { event_id: "purchase_PXS-9", value_paise: 69800, currency: "INR", contents: [{ id: "ai-business-automation-blueprint", quantity: 1, item_price_paise: 49900 }, { id: "business-communication-template-kit", quantity: 1, item_price_paise: 19900 }] };
const paidVerify = (test) => () => ({ ok: true, order_no: "PXS-9", invoice_no: "INV-9", order_status: "paid", test_mode: test, purchase: test ? null : PURCHASE,
  delivery: { downloads: [{ product_name: "The AI Business Automation Blueprint", slug: "ai-business-automation-blueprint", download_url: "https://pay.local/blueprint/d/a" }], pending: ["Business Communication Template Kit"], complete: false, emailed: true, email: "t@example.com" } });
// Off by default (no pixel id in the shipped page)
{
  const { b, page, pixelLoads } = await run({ width: 1280, height: 900 });
  ok(!(await page.$("#consentbar")) && pixelLoads() === 0 && (await page.$eval("#cookieLink", (e) => e.hidden)), "tracking off by default: no banner, no Meta script, no cookie link");
  await b.close();
}
// On, no choice yet: banner, nothing sent; Allow -> PageView + ViewContent; add-on, checkout, purchase once
{
  const { b, page, sent, pixelLoads } = await run({ width: 1280, height: 900 }, { track: TRK, rzp: "pay", verify: paidVerify(false), path: "?utm_source=facebook&utm_medium=paid_social&utm_campaign=bp_dec&junk=1" });
  ok(await page.isVisible("#consentbar") && pixelLoads() === 0, "consent banner shown; Meta script not loaded before a choice");
  await page.click("#consentbar [data-c=granted]");
  await page.waitForFunction(() => window.fbq && window.fbq.queue);
  let calls = await fbCalls(page);
  ok(pixelLoads() === 1 && calls[0][0] === "init" && calls[0][1] === "TESTPIXEL" && named(calls, "PageView").length === 1 && named(calls, "ViewContent")[0][2].value === 499 && named(calls, "ViewContent")[0][2].content_ids[0] === "ai-business-automation-blueprint", "after Allow: pixel init, PageView, ViewContent ₹499");
  const cb = page.locator("input[id^=bump_]");
  await cb.check(); await cb.uncheck(); await cb.check();
  calls = await fbCalls(page);
  const ad = named(calls, "AddOnSelected");
  ok(ad.length === 1 && ad[0][0] === "trackCustom" && ad[0][2].value === 199 && ad[0][2].content_ids[0] === "business-communication-template-kit", "AddOnSelected: custom event once, ₹199, Kit id");
  await fill(page); await page.click("#payBtn");
  await page.waitForSelector(".item");
  calls = await fbCalls(page);
  const ic = named(calls, "InitiateCheckout"), pu = named(calls, "Purchase");
  ok(ic.length === 1 && ic[0][2].value === 698 && ic[0][3].eventID === "ic_PXS-1" && ic[0][2].num_items === 2, "InitiateCheckout after the server priced the order: ₹698, 2 items, event id");
  ok(pu.length === 1 && pu[0][2].value === 698 && pu[0][2].currency === "INR" && pu[0][3].eventID === "purchase_PXS-9" && pu[0][2].content_ids.join() === "ai-business-automation-blueprint,business-communication-template-kit", "Purchase from server-verified facts: ₹698, both products, event id = order");
  await page.click("#again"); await page.waitForSelector(".item");
  ok(named(await fbCalls(page), "Purchase").length === 1, "'Check again' does not send a second Purchase");
  const c = sent.find((x) => x.action === "create");
  ok(c.attribution.utm_source === "facebook" && c.attribution.utm_campaign === "bp_dec" && c.attribution.utm_medium === "paid_social" && !("junk" in c.attribution), "UTM tags from the URL sent with the order (only utm_* keys)");
  // A reload of the same order (same browser) never repeats the Purchase
  await page.goto("https://pay.local/checkout/ai-business-automation-blueprint");
  await page.waitForSelector("#payBtn"); await fill(page); await page.click("#payBtn"); await page.waitForSelector(".item");
  ok(named(await fbCalls(page), "Purchase").length === 0, "same order seen again in this browser: no duplicate Purchase");
  const c2 = sent.filter((x) => x.action === "create").pop();
  ok(c2.attribution.utm_source === "facebook", "UTM kept for the session when the page is opened again without tags");
  await b.close();
}
// Declined: nothing loads or is sent, purchase still works
{
  const { b, page, pixelLoads } = await run({ width: 1280, height: 900 }, { track: TRK, rzp: "pay", verify: paidVerify(false), consent: "denied" });
  ok(!(await page.$("#consentbar")), "declined earlier: no banner");
  await fill(page); await page.click("#payBtn"); await page.waitForSelector(".item");
  ok(pixelLoads() === 0 && !(await page.evaluate(() => !!window.fbq)), "declined: no Meta script, no events, purchase completes");
  await b.close();
}
// Test mode: no tracking at all, even with consent
{
  const { b, page, pixelLoads } = await run({ width: 1280, height: 900 }, { track: TRK, rzp: "pay", verify: paidVerify(true), consent: "granted", path: "#test=k" });
  await fill(page); await page.click("#payBtn"); await page.waitForSelector(".item");
  ok(pixelLoads() === 0 && !(await page.evaluate(() => !!window.fbq)) && !(await page.$("#consentbar")), "test purchase: no banner, no Meta script, no events");
  await b.close();
}
// Other hosts (previews): off even when an id is set
{
  const { b, page, pixelLoads } = await run({ width: 1280, height: 900 }, { track: { pixelId: "TESTPIXEL", hosts: ["pay.prodxstore.com"] } });
  ok(!(await page.$("#consentbar")) && pixelLoads() === 0, "preview/other host: tracking stays off");
  await b.close();
}
// An fbq stub defined by someone else (e.g. a browser extension) must not stop Meta's script loading
{
  const { b, page, pixelLoads } = await run({ width: 1280, height: 900 }, { track: TRK, consent: "granted", stub: true });
  await page.waitForTimeout(300);
  const calls = await fbCalls(page);
  ok(pixelLoads() === 1 && calls.some((c) => c[0] === "init" && c[1] === "TESTPIXEL"), "existing fbq stub: Meta script still loaded, our init queued");
  await b.close();
}
// Banner on mobile: readable, buttons 44px, no overflow
{
  const { b, page } = await run({ width: 375, height: 760 }, { track: TRK });
  const h = await page.$eval("#consentbar [data-c=granted]", (e) => e.getBoundingClientRect().height);
  ok(h >= 44 && !(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), "consent banner on mobile: 44px buttons, no overflow");
  await page.screenshot({ path: `${OUT}/mobile-consent.png` });
  await b.close();
}
console.log(results.join("\n"));
console.log(`${results.filter((r) => r.startsWith("PASS")).length} passed, ${results.filter((r) => r.startsWith("FAIL")).length} failed`);

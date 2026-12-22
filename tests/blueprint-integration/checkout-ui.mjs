import { chromium } from "/home/claude/ai-business-automation-blueprint/node_modules/playwright/index.mjs";
import { readFileSync } from "node:fs";
const html = readFileSync("blueprint.html", "utf8");
const OFFER = { id: "11111111-2222-3333-4444-555555555555", title: "Add the Business Communication Template Kit for ₹199", description: "60 editable drafts for sales emails, WhatsApp replies, customer support, payment reminders and onboarding. Includes PDF, Word and copy-ready text.", price_paise: 19900, product_name: "Business Communication Template Kit" };
const results = [];
const ok = (c, l) => { results.push((c ? "PASS " : "FAIL ") + l); };
async function run(viewport, label, { offers = [OFFER], conflict = false } = {}) {
  const b = await chromium.launch(); const page = await b.newPage({ viewport });
  const sent = [];
  await page.route("https://checkout.razorpay.com/**", (r) => r.fulfill({ body: "window.Razorpay=function(o){this.on=()=>{};this.open=()=>{window.__rzp=o}};", contentType: "text/javascript" }));
  await page.route("https://fonts.googleapis.com/**", (r) => r.fulfill({ body: "" }));
  await page.route("https://xjqbhktzhhivbpgnqwgm.supabase.co/rest/v1/**", (r) => r.fulfill({ json: [{ name: "The AI Business Automation Blueprint", tagline: "t", price_paise: 49900, currency: "INR", sales_enabled: true, is_active: true }] }));
  let n = 0;
  await page.route("https://xjqbhktzhhivbpgnqwgm.supabase.co/functions/v1/pxs-checkout", async (r) => {
    const body = JSON.parse(r.request().postData()); sent.push(body);
    if (body.action === "offers") return r.fulfill({ json: { base_paise: 49900, offers } });
    if (body.action === "create" && conflict && n++ === 0) return r.fulfill({ status: 409, json: { error: "The price has changed. Please review the new total and confirm again.", code: "price_changed", offers: [{ ...OFFER, price_paise: 24900, title: "Add the Business Communication Template Kit for ₹249" }] } });
    return r.fulfill({ json: { key_id: "rzp_test_x", razorpay_order_id: "order_1", amount: body.expected_total_paise || 49900, currency: "INR", order_no: "PXS-1" } });
  });
  await page.route("https://pay.local/**", (r) => r.fulfill({ body: html, contentType: "text/html" }));
  await page.goto("https://pay.local/checkout/ai-business-automation-blueprint");
  await page.waitForSelector("#payBtn");
  return { b, page, sent };
}
// Desktop: unticked by default, summary + button update, keyboard toggle, only id + shown price sent
{
  const { b, page, sent } = await run({ width: 1280, height: 900 }, "desktop");
  const cb = page.locator("input[id^=bump_]");
  ok(await cb.count() === 1 && !(await cb.isChecked()), "desktop: add-on shown, not ticked by default");
  ok((await page.locator("#payBtn").textContent()).includes("₹499") && (await page.locator("#summary").textContent()).includes("₹499"), "desktop: total ₹499 before ticking");
  ok((await page.locator(".bump .bt").textContent()) === OFFER.title && (await page.locator(".bump .bd").textContent()).startsWith("60 editable drafts"), "desktop: brief copy shown");
  await cb.focus(); await page.keyboard.press("Space");
  ok(await cb.isChecked() && (await page.locator("#payBtn").textContent()).includes("₹698") && (await page.locator("#summary").textContent()).includes("Total (INR)₹698"), "keyboard Space ticks it: total ₹698");
  ok(await page.locator("#summary").getAttribute("aria-live") === "polite", "price change announced (aria-live)");
  ok((await page.locator("#summary").textContent()).match(/₹/g).length === 3, "amount shown once per line, INR total once");
  await page.screenshot({ path: "desktop-ticked.png", fullPage: true });
  await page.keyboard.press("Space");
  ok((await page.locator("#payBtn").textContent()).includes("₹499"), "untick: back to ₹499");
  await page.keyboard.press("Space");
  await page.fill("#name", "T"); await page.fill("#email", "t@example.com"); await page.check("#agree");
  await page.click("#payBtn"); await page.waitForFunction(() => window.__rzp);
  const c = sent.find((x) => x.action === "create");
  ok(c.offers.length === 1 && c.offers[0].id === OFFER.id && c.offers[0].price_paise === 19900 && c.expected_total_paise === 69800 && !("amount" in c) && !("price" in c), "sends only offer id, shown price and shown total");
  await b.close();
}
// Unticked submit sends no offers
{
  const { b, page, sent } = await run({ width: 1280, height: 900 }, "plain");
  await page.fill("#name", "T"); await page.fill("#email", "t@example.com"); await page.check("#agree");
  await page.click("#payBtn"); await page.waitForFunction(() => window.__rzp);
  ok(!("offers" in sent.find((x) => x.action === "create")), "unticked: no add-on sent (₹499 order)");
  await b.close();
}
// No offer available: no add-on UI, page as before
{
  const { b, page } = await run({ width: 1280, height: 900 }, "none", { offers: [] });
  ok(await page.locator(".bump").count() === 0 && (await page.locator("#payBtn").textContent()) === "Pay ₹499 securely" && await page.locator("#summary").count() === 0, "offer off: no add-on, button unchanged");
  await b.close();
}
// Stale quote: un-ticked again, new price shown, needs confirming again
{
  const { b, page, sent } = await run({ width: 1280, height: 900 }, "stale", { conflict: true });
  await page.check("input[id^=bump_]");
  await page.fill("#name", "T"); await page.fill("#email", "t@example.com"); await page.check("#agree");
  await page.click("#payBtn"); await page.waitForSelector("text=The price has changed");
  ok(!(await page.locator("input[id^=bump_]").isChecked()) && (await page.locator(".bump .bt").textContent()).includes("₹249") && (await page.locator("#payBtn").textContent()).includes("₹499") && !(await page.evaluate(() => !!window.__rzp)), "stale price: payment not opened, add-on un-ticked with the new price");
  await page.screenshot({ path: "desktop-stale.png", fullPage: true });
  await b.close();
}
// Mobile
{
  const { b, page } = await run({ width: 375, height: 812 }, "mobile");
  await page.check("input[id^=bump_]");
  const box = await page.locator(".bump").boundingBox();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  ok(box.width <= 375 && !overflow && (await page.locator("#payBtn").textContent()).includes("₹698"), "mobile 375px: fits, no horizontal scroll, ₹698");
  await page.locator(".bump").screenshot({ path: "mobile-bump.png" });
  await page.screenshot({ path: "mobile.png", fullPage: true });
  await b.close();
}
console.log(results.join("\n"));

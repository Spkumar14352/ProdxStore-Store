// M13B shared contract: keep byte-identical with ProdXStore frontend/src/lib/release-lifecycle.mjs.
// Managed public action modes use existing cta_text + coming_soon=true.
// The latter is a deliberate server-side checkout lock for non-store-sale modes.
export const RELEASE_MODES = Object.freeze({
  coming_soon: "Coming soon",
  early_access: "Request early access",
  closed_beta: "Join closed testing",
  launch_app: "Launch app",
  download_app: "Download app",
  external_plans: "View app plans",
});
export function publicHttps(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    const sensitive = /^(?:token|secret|api_key|apikey|access_token|test|test_key|password|auth|jwt|session|service_role|refresh_token)$/i;
    const keys = [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()];
    if (url.protocol !== "https:" || url.username || url.password || keys.some(k=>sensitive.test(k))) return null;
    return url.href;
  } catch { return null; }
}
export function releaseMode(row) {
  if (!row.coming_soon) return "legacy";
  return Object.keys(RELEASE_MODES).find(k => RELEASE_MODES[k] === row.cta_text) || "coming_soon";
}
export function managedActionUrl(value) {
  const safe = publicHttps(value);
  if (!safe) return null;
  const u = new URL(safe);
  if (u.hostname === "pay.prodxstore.com" || u.hostname === "prodxstore-pay.vercel.app" || u.hostname === "hq.prodxstore.com" || u.hostname === "storeadmin.prodxstore.com") return null;
  return safe;
}
export function releasePatch(mode, actionUrl) {
  if (!Object.hasOwn(RELEASE_MODES, mode)) throw new Error("Choose a supported release mode.");
  const url = mode === "coming_soon" ? null : managedActionUrl(actionUrl);
  if (mode !== "coming_soon" && !url) throw new Error("Enter a safe public HTTPS action URL, not a central checkout or private admin link.");
  return { coming_soon: true, cta_text: RELEASE_MODES[mode], external_checkout_url: url };
}
export function listingAction(row, checkoutBase = "https://pay.prodxstore.com") {
  const mode = releaseMode(row);
  if (row.is_active === false || row.show_in_store === false) return { mode, label: "Unavailable", url: null, commercial: false };
  if (mode !== "legacy") return { mode, label: RELEASE_MODES[mode], url: mode === "coming_soon" ? null : managedActionUrl(row.external_checkout_url), commercial: false };
  const external = publicHttps(row.external_checkout_url);
  if (row.external_checkout_url) return { mode, label: row.plans?.length ? "See plans" : "Buy now", url: external, commercial: !!external };
  if (row.currency === "INR") {
    const sellable = row.sales_enabled !== false && typeof row.slug === "string" && /^[a-z0-9-]+$/.test(row.slug);
    return { mode, label: sellable ? "Buy now" : "Not on sale", url: sellable ? checkoutBase + "/checkout/" + row.slug : null, commercial: sellable };
  }
  const site = publicHttps(row.landing_url);
  return { mode, label: row.plans?.length ? "See plans" : "Visit product", url: site, commercial: !!site };
}

// Existing catalogue price constraint is price_paise > 0. The 1-paise placeholder is never
// displayed or chargeable for the hidden, sales-disabled, coming-soon draft.
export function hiddenAppDraft(key, name, website) {
  if (typeof key !== "string" || !/^[a-z0-9-]+$/.test(key) || typeof name !== "string" || !name.trim()) throw new Error("Invalid application identity.");
  return { name:name.trim(),slug:"ecosystem-"+key,category:"Applications",landing_url:publicHttps(website),
    currency:"INR",price_paise:1,billing_period:"one-time",is_active:false,show_in_store:false,
    featured:false,sales_enabled:false,...releasePatch("coming_soon",null),display_order:999 };
}

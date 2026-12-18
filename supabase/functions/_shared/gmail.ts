// ProdXStore transactional email through the Gmail API (OAuth 2.0, scope gmail.send only).
//
// Every customer email is sent from, and replies go to, the one approved address below.
// There is no fallback sender: if Gmail isn't configured or refuses a message, the caller
// gets a failure result and records it. Payments and downloads never depend on email.
//
// Secrets (Supabase -> Edge Functions -> Secrets), never in code, GitHub or logs:
//   GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET   OAuth client (type "Web application")
//   GMAIL_REFRESH_TOKEN                    issued to prodxstoresupport@gmail.com for gmail.send
//   GMAIL_SENDER (optional)                if set, must equal APPROVED_SENDER (a safety check)

export const APPROVED_SENDER = "prodxstoresupport@gmail.com";
export const SENDER_NAME = "ProdXStore";
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.send";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Extra headers, e.g. an order reference. Values are sanitized. */
  headers?: Record<string, string>;
}

export type SendResult =
  | { ok: true; id: string; attempts: number }
  | { ok: false; code: string; retryable: boolean; attempts: number; detail: string };

interface Cfg { clientId: string; clientSecret: string; refreshToken: string; sender: string }

/** Reads the secrets at call time, so newly added secrets apply without a redeploy. */
export function gmailConfig(env: (k: string) => string | undefined = (k) => Deno.env.get(k)) {
  const clientId = env("GMAIL_CLIENT_ID") ?? "";
  const clientSecret = env("GMAIL_CLIENT_SECRET") ?? "";
  const refreshToken = env("GMAIL_REFRESH_TOKEN") ?? "";
  const sender = (env("GMAIL_SENDER") ?? APPROVED_SENDER).trim().toLowerCase();
  const configured = Boolean(clientId && clientSecret && refreshToken);
  const senderOk = sender === APPROVED_SENDER;
  return { configured, senderOk, cfg: { clientId, clientSecret, refreshToken, sender } as Cfg };
}

/** Booleans only, safe to log or show to an admin. */
export function gmailStatus() {
  const { configured, senderOk, cfg } = gmailConfig();
  return {
    client_id_present: cfg.clientId.length > 0,
    client_secret_present: cfg.clientSecret.length > 0,
    refresh_token_present: cfg.refreshToken.length > 0,
    sender_is_approved: senderOk,
    ready: configured && senderOk,
  };
}

// ---------------------------------------------------------------- access token (cached per instance)

let cached: { token: string; expiresAt: number; key: string } | null = null;
/** For tests: forget the cached access token. */
export function resetTokenCache() { cached = null; }

async function accessToken(cfg: Cfg): Promise<{ token: string } | { error: string; retryable: boolean }> {
  const key = cfg.clientId + "|" + cfg.refreshToken.slice(-6);
  if (cached && cached.key === key && cached.expiresAt - 60_000 > Date.now()) return { token: cached.token };
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId, client_secret: cfg.clientSecret,
        refresh_token: cfg.refreshToken, grant_type: "refresh_token",
      }),
    });
  } catch {
    return { error: "token_network_error", retryable: true };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || typeof data.access_token !== "string") {
    // invalid_grant: refresh token revoked, expired (7 days in "Testing" mode) or issued to another client.
    const reason = typeof data.error === "string" ? data.error.replace(/[^a-z_]/gi, "").slice(0, 40) : `http_${res.status}`;
    return { error: `token_${reason}`, retryable: res.status >= 500 || res.status === 429 };
  }
  if (typeof data.scope === "string" && !data.scope.split(" ").includes(GMAIL_SCOPE)) {
    return { error: "token_missing_gmail_send_scope", retryable: false };
  }
  cached = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000, key };
  return { token: data.access_token };
}

// ---------------------------------------------------------------- MIME

const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const wrap76 = (s: string) => s.replace(/.{1,76}/g, "$&\r\n");
const encWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

export function buildMime(m: Mail, sender = APPROVED_SENDER): string {
  const to = oneLine(m.to);
  if (!ADDRESS.test(to)) throw new Error("invalid_recipient");
  const boundary = "pxs_" + crypto.randomUUID().replace(/-/g, "");
  const extra = Object.entries(m.headers ?? {})
    .filter(([k]) => /^X-[A-Za-z0-9-]{1,40}$/.test(k))
    .map(([k, v]) => `${k}: ${oneLine(v).replace(/[^\x20-\x7e]/g, "").slice(0, 120)}`);
  return [
    `From: ${encWord(SENDER_NAME)} <${sender}>`,
    `Reply-To: ${sender}`,
    `To: ${to}`,
    `Subject: ${encWord(oneLine(m.subject).slice(0, 250))}`,
    "MIME-Version: 1.0",
    ...extra,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(b64(m.text)),
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(b64(m.html)),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}
const base64url = (s: string) => b64(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ---------------------------------------------------------------- send with controlled retries

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const retryDelaysMs = [500, 1500]; // up to 3 attempts in total

/**
 * Sends one message. Retries only transient failures (token-endpoint network errors, Gmail 429
 * rate limits and 5xx) and refreshes the access token once on 401. Never throws and never
 * returns secrets or message content. A send whose connection drops before any response is
 * not retried: Gmail may already have accepted it, and a retry could duplicate the email.
 */
export async function sendMail(m: Mail): Promise<SendResult> {
  const { configured, senderOk, cfg } = gmailConfig();
  if (!configured) return { ok: false, code: "not_configured", retryable: false, attempts: 0, detail: "Gmail secrets are not set" };
  if (!senderOk) return { ok: false, code: "sender_not_approved", retryable: false, attempts: 0, detail: `GMAIL_SENDER must be ${APPROVED_SENDER}` };
  let raw: string;
  try { raw = base64url(buildMime(m, cfg.sender)); } catch { return { ok: false, code: "invalid_recipient", retryable: false, attempts: 0, detail: "Recipient address is not valid" }; }

  let refreshed = false;
  let last: SendResult = { ok: false, code: "unknown", retryable: true, attempts: 0, detail: "" };
  for (let attempt = 1; attempt <= retryDelaysMs.length + 1; attempt++) {
    const t = await accessToken(cfg); // a 401 clears the cache below, so this fetches a fresh token
    if ("error" in t) {
      last = { ok: false, code: t.error, retryable: t.retryable, attempts: attempt, detail: "Could not get a Gmail access token" };
    } else {
      let res: Response | null = null;
      try {
        res = await fetch(SEND_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ raw }),
        });
      } catch {
        // Connection failed before a response: Gmail may or may not have the message, so don't retry.
        return { ok: false, code: "gmail_network_error", retryable: false, attempts: attempt, detail: "No response from Gmail" };
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.id === "string") return { ok: true, id: data.id, attempts: attempt };
      const reason = String(data?.error?.errors?.[0]?.reason ?? data?.error?.status ?? "").replace(/[^a-zA-Z_]/g, "").slice(0, 40);
      last = {
        ok: false, code: `gmail_${res.status}`, attempts: attempt,
        // 429 rateLimitExceeded is transient; dailyLimitExceeded/userRateLimitExceeded quota (also 429/403) is not.
        retryable: (res.status === 429 && !/daily|quota/i.test(reason)) || res.status >= 500 || (res.status === 401 && !refreshed),
        detail: reason || "Gmail refused the message",
      };
      if (res.status === 401 && !refreshed) { refreshed = true; cached = null; continue; }
    }
    if (!last.retryable || attempt > retryDelaysMs.length) break;
    await sleep(retryDelaysMs[attempt - 1]);
  }
  return last;
}

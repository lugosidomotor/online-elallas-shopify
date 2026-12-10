/**
 * Pure, unit-testable helpers (validation, crypto, config, Shopify search hygiene, e-mail templates)
 * for the Shopify + Cloudflare Worker online withdrawal function
 * (45/2014. (II. 26.) Korm. rendelet 22. § (1a)–(1c), (EU) 2023/2673 → 2011/83/EU 11a. cikk).
 */

import { IANA_TLDS } from "./tlds.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const VERSION = "1.0.0";
export const DEFAULT_SHOPIFY_API_VERSION = "2026-04";
export const URL_PLACEHOLDER = "[hivatkozás eltávolítva]";
export const EMAIL_PLACEHOLDER = "[e-mail-cím eltávolítva]";
export const MAX_TOKEN_LENGTH = 16384;
export const WHOLE_ORDER_TEXT = "Teljes rendelés";

/* ------------------------------------------------------------------------------------------------
 * Encoding & sanitising
 * ---------------------------------------------------------------------------------------------- */

export function base64UrlEncode(bytes) {
  let binary = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(str) {
  const normalized = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// Explicit URLs (scheme or www.), e-mail addresses and bare host names such as "evil.example/login".
// Bare hosts (also internationalised labels such as "ügyfélszolgálat.hu" or Unicode TLDs such as ".рф") are
// matched loosely and then confirmed against the IANA TLD list, so Hungarian text like "pl.Szék", "stb.ágy",
// "Kft.", "2.5m" or "1.ab3" is left alone.
const RE_URL = /\b(?:[a-z][a-z0-9+.-]{1,20}:\/\/|www\.)[^\s<>"']+/giu;
const RE_EMAIL = /[^\s<>"'@]+@[^\s<>"'@]+\.(?:[\p{L}\p{M}]{2,63}|xn--[a-z0-9-]{2,59})(?![\p{L}\p{N}\p{M}])/giu;
// \p{M} (combining marks) is part of many scripts' letters, e.g. Devanagari ".भारत" → xn--h2brj9c.
const RE_HOST = /(?<![\p{L}\p{N}\p{M}@.-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?\.)+(?:[\p{L}\p{M}]{2,63}|xn--[a-z0-9-]{2,59})(?![\p{L}\p{N}\p{M}-])(?:[/?#:][^\s<>"']*)?/giu;

/** Punycode form of a (possibly Unicode) TLD via the WHATWG URL parser (IDNA), or "" if it is not a valid label. */
function asciiTld(label) {
  if (/^[a-z0-9-]+$/i.test(label)) return label.toLowerCase();
  try {
    return new URL(`http://x.${label}`).hostname.split(".").pop() || "";
  } catch {
    return "";
  }
}

/**
 * Remove links and e-mail addresses from consumer-supplied free text. The acknowledgement must reproduce
 * the declaration (22. § (1c)), so this happens BEFORE the consumer confirms: what is confirmed, stored and
 * acknowledged is identical, and the store's authenticated sender cannot be used to mail phishing links
 * or contact addresses to an arbitrary recipient.
 */
// A bare host is removed when it has a path ("x.y/…") or ends in an IANA TLD (the same list mail clients use for
// auto-linking), so names typed without a space ("Dr.Kiss", "B.Kovács") are never mangled.
export function stripLinks(val) {
  return String(val ?? "")
    .normalize("NFC")
    .replace(RE_URL, URL_PLACEHOLDER)
    .replace(RE_EMAIL, EMAIL_PLACEHOLDER)
    .replace(RE_HOST, (match) => {
      const host = match.split(/[/?#:]/)[0];
      const tld = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
      return match.length > host.length || IANA_TLDS.has(asciiTld(tld)) ? URL_PLACEHOLDER : match;
    });
}

/** Plain single-line cleanup WITHOUT link stripping (used for the consumer's own e-mail address). */
function cleanLine(val, maxLen) {
  const s = String(val ?? "")
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen).trim() : s;
}

// Control characters are removed BEFORE link filtering, so sanitising is idempotent: the text shown for
// confirmation is exactly the text re-validated, stored and acknowledged.
export function sanitizeSingleLine(val, maxLen) {
  const s = stripLinks(String(val ?? "").replace(/[\r\n\t\x00-\x1F\x7F]+/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen).trim() : s;
}

export function sanitizeMultiLine(val, maxLen) {
  const s = stripLinks(String(val ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ""))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen).trim() : s;
}

export function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);
}

export function isValidEmail(email) {
  if (typeof email !== "string" || email.length < 5 || email.length > 254) return false;
  if (/[\s,;<>()\[\]\\"]/.test(email)) return false;
  if (email.includes("..")) return false;
  return /^[^@]+@[^@.][^@]*\.[^@.]{2,}$/.test(email);
}

/* ------------------------------------------------------------------------------------------------
 * Step 1 payload validation (only what 22. § (1a) requires is mandatory)
 * ---------------------------------------------------------------------------------------------- */

export function validatePayload(raw) {
  const errors = {};
  const customer_name = sanitizeSingleLine(raw?.customer_name, 120);
  const customer_email = cleanLine(raw?.customer_email, 254).toLowerCase();
  const order_number = sanitizeSingleLine(raw?.order_number, 80);
  const itemsRaw = sanitizeMultiLine(raw?.items_description, 1000);
  const note = sanitizeMultiLine(raw?.note, 1000);

  if (customer_name.length < 2) {
    errors.customer_name = "Kérjük, adja meg a nevét.";
  }
  if (!isValidEmail(customer_email)) {
    errors.customer_email = "Kérjük, adjon meg egy érvényes e-mail címet (erre küldjük az átvételi elismervényt).";
  }
  if (order_number.length < 1) {
    errors.order_number = "Kérjük, adja meg a rendelésszámot vagy a szerződést azonosító más adatot.";
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    data: {
      customer_name,
      customer_email,
      order_number,
      items_description: itemsRaw.length > 0 ? itemsRaw : WHOLE_ORDER_TEXT,
      note,
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Crypto, identifiers, time
 * ---------------------------------------------------------------------------------------------- */

export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(input)));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Keyed, domain-separated hash (rate-limit buckets, pseudonymous IP marker). */
export async function hashScoped(secret, scope, value) {
  return sha256Hex(`${secret}|${scope}|${String(value ?? "").toLowerCase().trim()}`);
}

export function randomHex(byteLen = 16) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return Array.from(buf).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** EL-ÉÉÉÉHHNN-XXXXXXXX (32 random bits per day; collisions are retried by the caller). */
export function generateReferenceCode(nowDate = new Date(), timeZone = "Europe/Budapest") {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(nowDate);
  const get = (t, d) => parts.find((p) => p.type === t)?.value || d;
  return `EL-${get("year", "1970")}${get("month", "01")}${get("day", "01")}-${randomHex(4).toUpperCase()}`;
}

export function formatLocalTimestamp(nowDate = new Date(), timeZone = "Europe/Budapest") {
  return new Intl.DateTimeFormat("hu-HU", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).format(nowDate);
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * Sign the Step 2 confirmation token: binds the exact declaration data, expiry and a single-use token id.
 * Deliberately NOT bound to the client IP: consumers legitimately switch networks (Wi-Fi ↔ mobile,
 * IPv4 ↔ IPv6) between the two steps. Replay is prevented by the UNIQUE token_id in D1.
 */
export async function signConfirmToken(secret, payloadObj) {
  const bodyB64 = base64UrlEncode(enc.encode(JSON.stringify(payloadObj)));
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(bodyB64));
  return `${bodyB64}.${base64UrlEncode(new Uint8Array(sigBuf))}`;
}

/**
 * Constant-time HMAC check (crypto.subtle.verify) + claim and expiry validation.
 * Max length: the largest valid declaration (all fields at max length in 4-byte UTF-8) signs to ~12.5 KB.
 */
export async function verifyConfirmToken(secret, token, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "invalid_format" };
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "invalid_format" };
  const [bodyB64, sigB64] = parts;
  let sigBytes;
  try {
    sigBytes = base64UrlDecode(sigB64);
  } catch {
    return { ok: false, reason: "invalid_signature_encoding" };
  }
  const key = await importHmacKey(secret);
  if (!(await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(bodyB64)))) {
    return { ok: false, reason: "invalid_signature" };
  }
  let parsed;
  try {
    parsed = JSON.parse(dec.decode(base64UrlDecode(bodyB64)));
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.tid !== "string" || !/^[a-f0-9]{32}$/.test(parsed.tid) || typeof parsed.exp !== "number" || !parsed.data) {
    return { ok: false, reason: "missing_claims" };
  }
  // An expired but authentic token still identifies its declaration: the caller may return an existing receipt.
  if (parsed.exp < nowSec) return { ok: false, reason: "expired", payload: parsed };
  return { ok: true, payload: parsed };
}

export function resolveCorsOrigin(requestOrigin, allowedOriginConfig) {
  if (!requestOrigin || !allowedOriginConfig) return "";
  const allowed = String(allowedOriginConfig).split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  const normalized = String(requestOrigin).trim().replace(/\/+$/, "");
  return allowed.includes(normalized) ? normalized : "";
}

/**
 * Resend idempotency key bound to the exact payload: a retry of the same message reuses the key (no duplicate
 * if the first response was lost), while a changed message gets a new key instead of a 409.
 */
export async function idempotencyKey(referenceCode, kind, payload) {
  return `${referenceCode}:${kind}:${(await sha256Hex(JSON.stringify(payload))).slice(0, 16)}`;
}

/* ------------------------------------------------------------------------------------------------
 * Configuration
 * ---------------------------------------------------------------------------------------------- */

const truthy = (v) => /^(1|true|yes|igen|on)$/i.test(String(v ?? "").trim());

/**
 * Read and validate Worker configuration. Secrets are never echoed; only missing variable NAMES are reported.
 */
export function readConfig(env = {}) {
  const missing = [];
  if (!env.DB) missing.push("DB (D1 binding)");
  if (!env.HMAC_SECRET || String(env.HMAC_SECRET).length < 32) missing.push("HMAC_SECRET (min. 32 karakter)");
  for (const name of ["ALLOWED_ORIGIN", "FROM_EMAIL", "ADMIN_NOTIFY_EMAIL", "RESEND_API_KEY"]) {
    if (!String(env[name] ?? "").trim()) missing.push(name);
  }
  const adminEmail = String(env.ADMIN_NOTIFY_EMAIL ?? "").trim();
  const retention = Number.parseInt(String(env.RETENTION_DAYS ?? "0"), 10);
  return {
    ok: missing.length === 0,
    missing,
    storeName: String(env.STORE_NAME ?? "").trim() || "Webáruház",
    companyName: String(env.COMPANY_NAME ?? "").trim(),
    companyAddress: String(env.COMPANY_ADDRESS ?? "").trim(),
    returnAddress: String(env.RETURN_ADDRESS ?? "").trim(),
    termsUrl: String(env.TERMS_URL ?? "").trim(),
    fromEmail: String(env.FROM_EMAIL ?? "").trim(),
    adminEmail,
    replyTo: String(env.REPLY_TO_EMAIL ?? "").trim() || adminEmail,
    timezone: String(env.TIMEZONE ?? "").trim() || "Europe/Budapest",
    sellerPaysReturn: truthy(env.SELLER_PAYS_RETURN),
    retentionDays: Number.isFinite(retention) && retention > 0 ? retention : 0,
    turnstile: Boolean(String(env.TURNSTILE_SECRET_KEY ?? "").trim()),
    shopify: {
      domain: String(env.SHOPIFY_STORE_DOMAIN ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, ""),
      token: String(env.SHOPIFY_ADMIN_TOKEN ?? "").trim(),
      apiVersion: /^\d{4}-\d{2}$/.test(String(env.SHOPIFY_API_VERSION ?? "").trim()) ? String(env.SHOPIFY_API_VERSION).trim() : DEFAULT_SHOPIFY_API_VERSION,
      tag: String(env.SHOPIFY_TAG ?? "").trim() || "elallas-bejelentve",
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Shopify order-name hygiene (Shopify search syntax is a query language, not a plain string)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Candidate order names for an exact lookup. Inputs containing anything but an optional leading "#" and
 * [A-Za-z0-9_-] are not searched at all, so search operators (spaces, OR, parentheses, colons, wildcards,
 * quotes) can never reach the Shopify query, and malformed numbers are never rewritten into other orders.
 */
export function shopifyOrderNameCandidates(input) {
  const cleaned = String(input ?? "").trim();
  // Only search inputs that already are a plausible order name; never "repair" them ("#10.01" ≠ "#1001").
  if (!/^#?[A-Za-z0-9_-]{1,40}$/.test(cleaned)) return [];
  const bare = cleaned.replace(/^#/, "");
  if (!bare) return [];
  if (/^\d+$/.test(bare)) return [`#${bare}`, bare];
  return cleaned.startsWith("#") ? [`#${bare}`, bare] : [bare, `#${bare}`];
}

export function shopifyOrderSearchQuery(candidates) {
  return candidates.map((c) => `name:"${c}"`).join(" OR ");
}

/* ------------------------------------------------------------------------------------------------
 * E-mail templates
 * ---------------------------------------------------------------------------------------------- */

export function businessLabel(cfg) {
  if (!cfg.companyName || cfg.companyName === cfg.storeName) return cfg.storeName;
  return `${cfg.storeName} (${cfg.companyName})`;
}

function businessWithAddress(cfg) {
  const inner = [cfg.companyName && cfg.companyName !== cfg.storeName ? cfg.companyName : "", cfg.companyAddress].filter(Boolean);
  return inner.length ? `${cfg.storeName} (${inner.join(", ")})` : cfg.storeName;
}

export function returnCostText(cfg) {
  return cfg.sellerPaysReturn
    ? "A termék visszaküldésének közvetlen költségét a vállalkozás viseli."
    : "A termék visszaküldésének közvetlen költsége a 45/2014. (II. 26.) Korm. rendelet alapján – amennyiben erről a szerződéskötés előtt tájékoztatást kapott, és azt a vállalkozás nem vállalta át – a fogyasztót terheli.";
}

export function declarationText(cfg, data) {
  return `Alulírott ${data.customer_name} kijelentem, hogy elállok a(z) ${businessWithAddress(cfg)} webáruházban kötött, alább megjelölt szerződéstől.`;
}

/**
 * Átvételi elismervény (22. § (1c)): the full content of the declaration + day and time of submission,
 * on a durable medium. Plain text + escaped HTML (no consumer-supplied markup, links already stripped).
 */
export function buildCustomerEmail(cfg, { referenceCode, submittedAtLocal, data }) {
  const subject = `Átvételi elismervény elállási nyilatkozatról – ${referenceCode}`;
  const rows = [
    ["Iktatószám", referenceCode],
    ["A nyilatkozat elküldésének (beérkezésének) napja és időpontja", submittedAtLocal],
    ["Fogyasztó neve", data.customer_name],
    ["E-mail cím (visszaigazoláshoz)", data.customer_email],
    ["Rendelésszám / szerződés azonosítója", data.order_number],
    ["Elállással érintett termék(ek)", data.items_description],
    ["Megjegyzés", data.note],
  ].filter((r) => r[1]);

  const next = [
    "A terméke(ke)t az elállás közlésétől számított 14 napon belül kérjük visszaküldeni" + (cfg.returnAddress ? ` az alábbi címre: ${cfg.returnAddress}.` : ". A visszaküldés módját az ÁSZF tartalmazza."),
    returnCostText(cfg),
    "Jogszerű elállás esetén a visszatérítést a nyilatkozat beérkezésétől számított legfeljebb 14 napon belül teljesítjük (a termék visszaérkezéséig vagy a visszaküldés igazolásáig visszatartási joggal).",
    "Ez a levél a nyilatkozat beérkezésének visszaigazolása; önmagában nem jelenti a jogszabályi kivételek (pl. egyedi gyártású termék) elbírálását.",
  ];
  const contact = [cfg.replyTo ? `Kérdés esetén válaszoljon erre az e-mailre (${cfg.replyTo}).` : "", cfg.termsUrl ? `ÁSZF: ${cfg.termsUrl}` : ""].filter(Boolean);
  const signature = [businessLabel(cfg), cfg.companyAddress ? `Székhely: ${cfg.companyAddress}` : ""].filter(Boolean);

  const text = [
    `Tisztelt ${data.customer_name}!`,
    "",
    `A(z) ${businessLabel(cfg)} ezúton tartós adathordozón igazolja, hogy online elállási nyilatkozata beérkezett (45/2014. (II. 26.) Korm. rendelet 22. § (1c)).`,
    "",
    "A nyilatkozat tartalma:",
    "--------------------------------------------------",
    declarationText(cfg, data),
    ...rows.map(([k, v]) => `- ${k}: ${v}`),
    "--------------------------------------------------",
    "",
    "Tudnivalók:",
    ...next.map((l) => `- ${l}`),
    "",
    ...contact,
    "",
    "Biztonsági tájékoztató: ha nem Ön nyújtotta be ezt a nyilatkozatot, kérjük, hagyja figyelmen kívül ezt az üzenetet, vagy jelezze nekünk.",
    "",
    "Üdvözlettel:",
    ...signature,
  ].join("\n");

  const td = "padding:8px 12px;border-bottom:1px solid #e2e8f0;vertical-align:top;";
  const html = `<!DOCTYPE html>
<html lang="hu"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;line-height:1.55;max-width:620px;margin:0 auto;padding:20px;">
  <h2 style="margin:0 0 12px;font-size:20px;">Átvételi elismervény elállási nyilatkozatról</h2>
  <p>Tisztelt <strong>${escapeHtml(data.customer_name)}</strong>!</p>
  <p>A(z) <strong>${escapeHtml(businessLabel(cfg))}</strong> ezúton tartós adathordozón igazolja, hogy online elállási nyilatkozata beérkezett (45/2014. (II. 26.) Korm. rendelet 22. § (1c)).</p>
  <p style="margin:16px 0 6px;"><strong>A nyilatkozat tartalma:</strong></p>
  <p style="margin:0 0 8px;">${escapeHtml(declarationText(cfg, data))}</p>
  <table style="width:100%;border-collapse:collapse;margin:8px 0 16px;background:#f8fafc;border:1px solid #e2e8f0;">
    ${rows.map(([k, v]) => `<tr><td style="${td}width:40%;color:#475569;">${escapeHtml(k)}</td><td style="${td}">${escapeHtml(v).replace(/\n/g, "<br>")}</td></tr>`).join("\n    ")}
  </table>
  <p style="margin:0 0 6px;"><strong>Tudnivalók:</strong></p>
  <ul style="margin:0 0 16px;padding-left:20px;">${next.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
  ${contact.map((l) => `<p style="margin:0 0 6px;">${escapeHtml(l)}</p>`).join("")}
  <p style="font-size:13px;color:#64748b;margin-top:20px;border-top:1px solid #e2e8f0;padding-top:12px;">Biztonsági tájékoztató: ha nem Ön nyújtotta be ezt a nyilatkozatot, kérjük, hagyja figyelmen kívül ezt az üzenetet, vagy jelezze nekünk.</p>
  <p style="font-size:13px;color:#475569;">Üdvözlettel:<br>${signature.map(escapeHtml).join("<br>")}</p>
</body></html>`;

  return { subject, text, html };
}

/**
 * Internal notification. No consumer-controlled Reply-To: staff must answer in a new e-mail and must not
 * quote internal Shopify data back to an unverified submitter.
 */
export function buildAdminEmail(cfg, { referenceCode, submittedAtLocal, data, shopifyStatus, customerEmailStatus, reason = "" }) {
  const verified = /^(matched|partial):/.test(String(shopifyStatus || ""));
  const custStatus = String(customerEmailStatus || "");
  const manual = reason !== "" || custStatus.startsWith("deferred:") || custStatus.startsWith("final:");
  const retrying = !manual && (custStatus === "pending" || custStatus.startsWith("failed:"));
  const flag = manual ? "[KÉZI TEENDŐ] " : "";
  const subject = `${flag}[Elállás] ${referenceCode} – ${data.order_number}`;
  const text = [
    `Új online elállási nyilatkozat érkezett (${businessLabel(cfg)}).`,
    reason ? `\nFIGYELEM: ${reason}` : "",
    "",
    `Iktatószám: ${referenceCode}`,
    `Elküldés (beérkezés): ${submittedAtLocal}`,
    `Shopify rendelés-egyeztetés: ${verified ? "rendelésszám + e-mail egyezik" : "NEM ellenőrzött"} (${shopifyStatus || "—"})`,
    `Ügyfél átvételi elismervény: ${customerEmailStatus || "—"}`,
    "",
    "--------------------------------------------------",
    declarationText(cfg, data),
    `Fogyasztó neve: ${data.customer_name}`,
    `E-mail: ${data.customer_email}`,
    `Rendelésszám / azonosító: ${data.order_number}`,
    `Érintett termék(ek): ${data.items_description}`,
    `Megjegyzés: ${data.note || "—"}`,
    "--------------------------------------------------",
    "",
    "Az ügyfélnek új e-mailben válaszolj; ellenőrizetlen beküldőnek ne idézz vissza belső rendelési adatot.",
    manual ? "Az ügyfél nem kapott automatikus átvételi elismervényt: küldd meg neki kézzel, indokolatlan késedelem nélkül (22. § (1c))." : "",
    retrying ? "Az ügyfél átvételi elismervénye még nem ment ki; az automatikus újrapróbálás folyamatban van (végleges hiba esetén külön értesítés érkezik)." : "",
  ]
    .filter((l, i, arr) => !(l === "" && arr[i - 1] === ""))
    .join("\n");
  return { subject, text };
}

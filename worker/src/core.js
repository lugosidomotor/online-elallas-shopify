/**
 * Core logic of the online withdrawal Worker (kept out of index.js: workerd treats every named export of the
 * main module as an entrypoint, so the main module may only export the default handler object).
 *
 *   GET  /health                  -> konfiguráció állapota (titkok nélkül)
 *   POST /api/withdrawal/prepare  -> 1. lépés: validálás + 15 perces, aláírt megerősítő token
 *   POST /api/withdrawal/confirm  -> 2. lépés: „Elállás megerősítése” – atomi, idempotens rögzítés D1-ben,
 *                                    átvételi elismervény (Resend), háttérben Shopify-címke + belső értesítő
 *   cron                          -> e-mail / Shopify újrapróbálás, végleges hiba riasztás, adattakarítás
 */

import {
  VERSION,
  validatePayload,
  hashScoped,
  randomHex,
  generateReferenceCode,
  formatLocalTimestamp,
  signConfirmToken,
  verifyConfirmToken,
  resolveCorsOrigin,
  readConfig,
  shopifyOrderNameCandidates,
  shopifyOrderSearchQuery,
  buildCustomerEmail,
  buildAdminEmail,
  idempotencyKey,
} from "./lib.js";

export const TOKEN_TTL_SECONDS = 900;
export const MAX_BODY_BYTES = 16 * 1024;
export const FETCH_TIMEOUT_MS = 8000;
export const LIMITS = {
  prepareIp: { window: 900, max: 20 },
  confirmIp: { window: 900, max: 30 },
  mailRecipient: { window: 3600, max: 3 },
  mailGlobal: { window: 3600, max: 60 },
};
export const RETRY = {
  maxAttempts: 5, // customer / admin e-mail attempts
  alertMaxAttempts: 10, // staff alert about an unacknowledged declaration
  shopifyMaxAttempts: 3,
  windowSeconds: 3 * 86400, // after this, pending work is finalised (and staff alerted where relevant)
  minAgeSeconds: 300, // leave fresh rows to the request's own background work
  batch: 25,
  // External calls (Resend / Shopify) per cron run: stays under the Workers Free plan's 50 subrequests.
  cronExternalBudget: 40,
};
export const IP_HASH_TTL_SECONDS = 30 * 86400;

/** Start of the next e-mail quota window (quota-deferred acknowledgements wait until then). */
export function nextQuotaWindow(nowSec) {
  const w = LIMITS.mailRecipient.window;
  return nowSec - (nowSec % w) + w;
}

/** Exponential retry backoff for failed acknowledgements: 5 min, 10, 20, … capped at 6 hours. */
export function retryBackoff(attempts) {
  return Math.min(RETRY.minAgeSeconds * 2 ** Math.max(0, attempts - 1), 6 * 3600);
}

const MSG = {
  config: "Az elállási felület átmenetileg nem érhető el (szerver-konfiguráció). Kérjük, küldje el elállási nyilatkozatát e-mailben.",
  tooLarge: "A kérés mérete túl nagy.",
  badJson: "Érvénytelen kérés.",
  honeypot: "Érvénytelen beküldés.",
  rateLimited: "Túl sok próbálkozás erről a hálózatról. Kérjük, próbálja újra néhány perc múlva, vagy küldje el nyilatkozatát e-mailben.",
  turnstile: "A robotvédelmi ellenőrzés sikertelen. Kérjük, ismételje meg az ellenőrzést, majd kattintson újra a Tovább gombra.",
  expired: "A megerősítési időkeret (15 perc) lejárt. Kérjük, ellenőrizze az adatokat, és kattintson újra a Tovább gombra.",
  invalidToken: "Érvénytelen megerősítési munkamenet. Kérjük, kezdje újra az 1. lépéstől.",
  saveFailed: "A nyilatkozatot technikai hiba miatt most nem sikerült rögzíteni. Kérjük, kattintson újra az „Elállás megerősítése” gombra, vagy küldje el nyilatkozatát e-mailben.",
  unexpected: "Váratlan szerverhiba történt. Kérjük, próbálja újra, vagy küldje el nyilatkozatát e-mailben.",
  notFound: "Nem található végpont.",
  methodNotAllowed: "Nem engedélyezett metódus.",
  forbiddenOrigin: "Nem engedélyezett forrás.",
};

/* ------------------------------------------------------------------------------------------------
 * HTTP helpers
 * ---------------------------------------------------------------------------------------------- */

function baseHeaders(origin) {
  const h = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  };
  if (origin) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, GET, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type";
    h["Access-Control-Max-Age"] = "600";
  }
  return h;
}

export function jsonResponse(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...baseHeaders(origin), ...extra },
  });
}

/** 204 responses must not have a body (a body makes the Response constructor throw). */
function preflightResponse(origin) {
  return new Response(null, { status: 204, headers: baseHeaders(origin) });
}

async function fetchWithTimeout(url, init = {}, ms = FETCH_TIMEOUT_MS) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

/** Stream the body with a hard byte cap (Content-Length may be absent or wrong). */
async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("Content-Length") || "0");
  if (declared > maxBytes) return { ok: false, status: 413, error: MSG.tooLarge };
  if (!request.body) return { ok: false, status: 400, error: MSG.badJson };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      return { ok: false, status: 413, error: MSG.tooLarge };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const data = JSON.parse(new TextDecoder().decode(buf));
    if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, status: 400, error: MSG.badJson };
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, error: MSG.badJson };
  }
}

/** Atomic fixed-window counter (single statement with RETURNING; window start is part of the key). */
async function hitLimit(db, scope, key, windowSeconds, nowSec) {
  const windowStart = nowSec - (nowSec % windowSeconds);
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, window_start, hit_count) VALUES (?1, ?2, 1)
       ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1
       RETURNING hit_count`
    )
    .bind(`${scope}:${key}:${windowStart}`, windowStart)
    .first();
  return Number(row?.hit_count ?? 1);
}

/* ------------------------------------------------------------------------------------------------
 * External services
 * ---------------------------------------------------------------------------------------------- */

async function verifyTurnstile(secretKey, token, clientIp) {
  if (!secretKey) return true;
  if (!token || typeof token !== "string" || token.length > 4096) return false;
  const form = new URLSearchParams();
  form.set("secret", secretKey);
  form.set("response", token);
  if (clientIp) form.set("remoteip", clientIp);
  try {
    const res = await fetchWithTimeout("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const data = await res.json();
    return Boolean(data?.success);
  } catch {
    return false;
  }
}

async function sendResendEmail(apiKey, payload, idempotencyKey) {
  try {
    const res = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: true, status: `sent:${data?.id || res.status}` };
    }
    const errText = await res.text().catch(() => "");
    return { ok: false, status: `failed:${res.status}:${errText.replace(/\s+/g, " ").slice(0, 120)}` };
  } catch (err) {
    return { ok: false, status: `failed:${String(err?.name || err?.message || err).slice(0, 120)}` };
  }
}

/** Send with an idempotency key bound to this exact payload (see lib.idempotencyKey). */
async function sendKeyed(apiKey, payload, referenceCode, kind) {
  return sendResendEmail(apiKey, payload, await idempotencyKey(referenceCode, kind, payload));
}

function customerPayload(cfg, fromHeader, ctx) {
  const mail = buildCustomerEmail(cfg, ctx);
  return { from: fromHeader, to: [ctx.data.customer_email], reply_to: cfg.replyTo, subject: mail.subject, text: mail.text, html: mail.html };
}

function adminPayload(cfg, fromHeader, mail) {
  return { from: fromHeader, to: [cfg.adminEmail], subject: mail.subject, text: mail.text };
}

function fromHeaderOf(cfg) {
  return `${cfg.storeName.replace(/[<>"\r\n]/g, "")} <${cfg.fromEmail}>`;
}

/**
 * Optional Shopify Admin GraphQL integration. Exact order-name + e-mail match only; adds a tag (tagsAdd,
 * atomic) and appends a note line. Never reveals the match state to the browser.
 */
export async function syncShopifyOrder(cfg, { orderNumber, customerEmail, referenceCode, submittedAtLocal }) {
  const { domain, token, apiVersion, tag } = cfg.shopify;
  if (!domain || !token) return "disabled";
  const candidates = shopifyOrderNameCandidates(orderNumber);
  if (candidates.length === 0) return "skipped:unsearchable_order";

  const endpoint = `https://${domain}/admin/api/${apiVersion}/graphql.json`;
  const gql = async (query, variables) => {
    const res = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`http_${res.status}`);
    const json = await res.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) throw new Error("graphql_errors");
    return json?.data;
  };

  try {
    const found = await gql(
      `query FindOrder($q: String!) { orders(first: 5, query: $q) { edges { node { id name email note } } } }`,
      { q: shopifyOrderSearchQuery(candidates) }
    );
    const wanted = new Set(candidates.map((c) => c.toLowerCase()));
    const email = String(customerEmail).toLowerCase().trim();
    const matches = (found?.orders?.edges || [])
      .map((e) => e?.node)
      .filter((n) => n && wanted.has(String(n.name || "").toLowerCase()) && String(n.email || "").toLowerCase().trim() === email);
    if (matches.length === 0) return "unmatched";
    if (matches.length > 1) return "ambiguous";
    const order = matches[0];

    const tagged = await gql(
      `mutation AddTag($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { node { id } userErrors { message } } }`,
      { id: order.id, tags: [tag] }
    );
    if ((tagged?.tagsAdd?.userErrors || []).length > 0 || !tagged?.tagsAdd?.node?.id) return `error:tag_failed:${order.name}`;

    if (String(order.note || "").includes(referenceCode)) return `matched:${order.name}`;
    const line = `[${submittedAtLocal}] Online elállás bejelentve (${referenceCode})`;
    const updated = await gql(
      `mutation UpdateNote($input: OrderInput!) { orderUpdate(input: $input) { order { id } userErrors { message } } }`,
      { input: { id: order.id, note: order.note ? `${order.note}\n${line}` : line } }
    );
    // Tagged, but the note could not be written: "partial" is retried by the cron (tagsAdd is idempotent and
    // the note line is only appended when the reference is not already present).
    if ((updated?.orderUpdate?.userErrors || []).length > 0 || !updated?.orderUpdate?.order?.id) return `partial:${order.name}:note_failed`;
    return `matched:${order.name}`;
  } catch (err) {
    return `error:${String(err?.message || "exception").slice(0, 60)}`;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Persistence
 * ---------------------------------------------------------------------------------------------- */

function rowToContext(row) {
  return {
    referenceCode: row.reference_code,
    submittedAtLocal: row.submitted_at_local,
    data: {
      customer_name: row.customer_name,
      customer_email: row.customer_email,
      order_number: row.order_number,
      items_description: row.items_description,
      note: row.note || "",
    },
  };
}

async function findByToken(db, tid) {
  return db.prepare("SELECT * FROM withdrawals WHERE token_id = ?1").bind(tid).first();
}

/**
 * Single INSERT = atomic acceptance. The UNIQUE token_id is the replay guard, so a failed insert never
 * "consumes" the confirmation token, and a repeated confirmation returns the already stored declaration.
 */
async function persistWithdrawal(db, cfg, { tid, data, ipHash, nowDate, nowSec }) {
  const submittedAtUtc = nowDate.toISOString();
  const submittedAtLocal = formatLocalTimestamp(nowDate, cfg.timezone);
  const shopifyInitial = cfg.shopify.domain && cfg.shopify.token ? "pending" : "disabled";
  for (let attempt = 0; attempt < 4; attempt++) {
    const referenceCode = generateReferenceCode(nowDate, cfg.timezone);
    try {
      await db
        .prepare(
          `INSERT INTO withdrawals (
             reference_code, token_id, submitted_at_utc, submitted_at_local,
             customer_name, customer_email, order_number, items_description, note,
             ip_hash, shopify_sync_status, created_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
        )
        .bind(referenceCode, tid, submittedAtUtc, submittedAtLocal, data.customer_name, data.customer_email, data.order_number, data.items_description, data.note, ipHash, shopifyInitial, nowSec)
        .run();
      return { created: true, row: { reference_code: referenceCode, submitted_at_local: submittedAtLocal, customer_email_status: "pending", ...data } };
    } catch (err) {
      const msg = String(err?.message || err);
      if (/UNIQUE/i.test(msg) && /token_id/i.test(msg)) {
        const existing = await findByToken(db, tid);
        if (existing) return { created: false, row: existing };
      }
      if (/UNIQUE/i.test(msg) && /reference_code/i.test(msg)) continue;
      throw err;
    }
  }
  throw new Error("reference_code_exhausted");
}

async function safeRun(stmt) {
  try {
    await stmt.run();
    return true;
  } catch (err) {
    console.error("D1 update failed:", String(err?.message || err));
    return false;
  }
}

function receiptBody(row, extra = {}) {
  const ctx = rowToContext(row);
  const status = String(row.customer_email_status || "");
  return {
    ok: true,
    reference_code: ctx.referenceCode,
    submitted_at_local: ctx.submittedAtLocal,
    email_sent: status.startsWith("sent:"),
    email_deferred: status.startsWith("deferred:"),
    summary: ctx.data,
    ...extra,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Handlers
 * ---------------------------------------------------------------------------------------------- */

async function handlePrepare(request, env, cfg, origin, net) {
  if ((await hitLimit(env.DB, "prep", net.ipHash, LIMITS.prepareIp.window, net.nowSec)) > LIMITS.prepareIp.max) {
    return jsonResponse({ ok: false, error: MSG.rateLimited }, 429, origin);
  }
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);

  if (parsed.data.website && String(parsed.data.website).trim() !== "") {
    return jsonResponse({ ok: false, error: MSG.honeypot }, 400, origin);
  }
  // Validate BEFORE Turnstile: siteverify consumes the single-use Turnstile token.
  const validation = validatePayload(parsed.data);
  if (!validation.ok) return jsonResponse({ ok: false, errors: validation.errors }, 422, origin);

  if (!(await verifyTurnstile(env.TURNSTILE_SECRET_KEY, parsed.data.turnstile_token, net.ip))) {
    return jsonResponse({ ok: false, error: MSG.turnstile, reason: "turnstile" }, 400, origin);
  }

  const token = await signConfirmToken(env.HMAC_SECRET, {
    v: 1,
    tid: randomHex(16),
    iat: net.nowSec,
    exp: net.nowSec + TOKEN_TTL_SECONDS,
    data: validation.data,
  });
  return jsonResponse({ ok: true, summary: validation.data, confirm_token: token, expires_in_seconds: TOKEN_TTL_SECONDS }, 200, origin);
}

async function handleConfirm(request, env, ctx, cfg, origin, net) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);

  const verified = await verifyConfirmToken(env.HMAC_SECRET, parsed.data.confirm_token, net.nowSec);
  // An authentic token always maps to at most one declaration: answer repeats (lost response, double click,
  // retry after the 15-minute window) with the stored receipt, without charging any quota.
  if (verified.payload?.tid) {
    const existing = await findByToken(env.DB, verified.payload.tid);
    if (existing) return jsonResponse(receiptBody(existing, { replayed: true }), 200, origin);
  }
  if (!verified.ok) {
    return jsonResponse({ ok: false, error: verified.reason === "expired" ? MSG.expired : MSG.invalidToken, reason: verified.reason }, 400, origin);
  }
  const { tid } = verified.payload;
  // Re-validate the signed data (defence in depth; also normalises payloads signed by older versions).
  const revalidated = validatePayload(verified.payload.data);
  if (!revalidated.ok) return jsonResponse({ ok: false, error: MSG.invalidToken, reason: "invalid_payload" }, 400, origin);
  const data = revalidated.data;

  if ((await hitLimit(env.DB, "conf", net.ipHash, LIMITS.confirmIp.window, net.nowSec)) > LIMITS.confirmIp.max) {
    return jsonResponse({ ok: false, error: MSG.rateLimited }, 429, origin);
  }

  let persisted;
  try {
    persisted = await persistWithdrawal(env.DB, cfg, { tid, data, ipHash: net.ipHash, nowDate: new Date(net.nowSec * 1000), nowSec: net.nowSec });
  } catch (err) {
    console.error("withdrawal insert failed:", String(err?.message || err));
    return jsonResponse({ ok: false, error: MSG.saveFailed, reason: "save_failed" }, 503, origin);
  }
  if (!persisted.created) return jsonResponse(receiptBody(persisted.row, { replayed: true }), 200, origin);

  const referenceCode = persisted.row.reference_code;
  const submittedAtLocal = persisted.row.submitted_at_local;
  const fromHeader = fromHeaderOf(cfg);
  const mailCtx = { referenceCode, submittedAtLocal, data };

  // E-mail quotas are charged only for NEW declarations. Over quota the declaration is still recorded; the
  // acknowledgement is deferred (the cron sends it as soon as the quota allows) and staff are alerted.
  const emailAllowed = await mailQuotaAllows(env, data.customer_email, net.nowSec);
  let customer = { ok: false, status: "deferred:rate_limit" };
  if (emailAllowed) {
    customer = await sendKeyed(env.RESEND_API_KEY, customerPayload(cfg, fromHeader, mailCtx), referenceCode, "customer");
  }
  const nextAttempt = !emailAllowed ? nextQuotaWindow(net.nowSec) : customer.ok ? 0 : net.nowSec + retryBackoff(1);
  await safeRun(
    env.DB.prepare(
      "UPDATE withdrawals SET customer_email_status = ?1, customer_email_attempts = customer_email_attempts + ?2, customer_next_attempt_at = ?3 WHERE reference_code = ?4"
    ).bind(customer.status, emailAllowed ? 1 : 0, nextAttempt, referenceCode)
  );

  // Shopify tagging and the internal notification must not delay the consumer's response; they run under
  // waitUntil, and the cron completes anything still pending (waitUntil is best-effort, not guaranteed).
  const background = (async () => {
    const shopifyStatus = await syncShopifyOrder(cfg, { orderNumber: data.order_number, customerEmail: data.customer_email, referenceCode, submittedAtLocal });
    const reason = customer.status.startsWith("deferred:")
      ? "Az e-mail-keret (címzettenként vagy óránként) miatt az ügyfél átvételi elismervénye késik; a rendszer automatikusan elküldi, amint a keret engedi."
      : "";
    const adminMail = buildAdminEmail(cfg, { ...mailCtx, shopifyStatus, customerEmailStatus: customer.status, reason });
    const adminRes = await sendKeyed(env.RESEND_API_KEY, adminPayload(cfg, fromHeader, adminMail), referenceCode, "admin");
    await safeRun(
      env.DB.prepare(
        `UPDATE withdrawals SET shopify_sync_status = ?1, shopify_sync_attempts = shopify_sync_attempts + ?2,
           admin_email_status = ?3, admin_email_attempts = admin_email_attempts + 1 WHERE reference_code = ?4`
      ).bind(shopifyStatus, shopifyStatus === "disabled" ? 0 : 1, adminRes.status, referenceCode)
    );
  })().catch((err) => console.error("background tasks failed:", String(err?.message || err)));

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(background);
  else await background;

  return jsonResponse(
    { ok: true, reference_code: referenceCode, submitted_at_local: submittedAtLocal, email_sent: customer.ok, email_deferred: !emailAllowed, summary: data },
    200,
    origin
  );
}

/** Per-recipient, then global hourly e-mail quota (the global bucket is only charged when the first passes). */
async function mailQuotaAllows(env, email, nowSec) {
  const emailHash = await hashScoped(env.HMAC_SECRET, "email", email);
  if ((await hitLimit(env.DB, "mail-rcpt", emailHash, LIMITS.mailRecipient.window, nowSec)) > LIMITS.mailRecipient.max) return false;
  return (await hitLimit(env.DB, "mail-all", "global", LIMITS.mailGlobal.window, nowSec)) <= LIMITS.mailGlobal.max;
}

/* ------------------------------------------------------------------------------------------------
 * Maintenance (cron): retries, final-failure alerts, data minimisation
 * ---------------------------------------------------------------------------------------------- */

export async function runMaintenance(env, nowSec = Math.floor(Date.now() / 1000)) {
  const report = { shopify: 0, customer: 0, deferredSent: 0, customerFinal: 0, alerts: 0, admin: 0, budgetExhausted: false, dbErrors: 0 };
  if (!env?.DB) return report;
  const db = env.DB;
  const cfg = readConfig(env);
  // Failed writes are counted; the run continues and then fails, so Cloudflare reports the cron as failed.
  const write = async (stmt) => {
    if (!(await safeRun(stmt))) report.dbErrors++;
  };

  if (cfg.ok) {
    const fromHeader = fromHeaderOf(cfg);
    const minCreated = nowSec - RETRY.windowSeconds;
    const maxCreated = nowSec - RETRY.minAgeSeconds;
    let budget = RETRY.cronExternalBudget;
    const spend = (n) => {
      if (budget < n) {
        report.budgetExhausted = true;
        return false;
      }
      budget -= n;
      return true;
    };
    const select = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results || [];

    // 1) Customer acknowledgements (legal duty first): give up after maxAttempts / the retry window and hand
    //    over to staff via the alert outbox; deferred ones are sent as soon as the quota allows.
    // One due-time queue: rows blocked by the quota are parked until the next quota window and failed ones back
    // off exponentially, so blocked rows can never occupy the batch run after run (no starvation).
    const customerQueue = await select(
      `SELECT * FROM withdrawals WHERE (customer_email_status = 'pending' OR customer_email_status LIKE 'failed:%' OR customer_email_status LIKE 'deferred:%')
         AND created_at <= ?1 AND customer_next_attempt_at <= ?2 ORDER BY customer_next_attempt_at, id LIMIT ?3`,
      maxCreated,
      nowSec,
      RETRY.batch
    );
    for (const row of customerQueue) {
      const status = String(row.customer_email_status);
      if (Number(row.customer_email_attempts) >= RETRY.maxAttempts || Number(row.created_at) < minCreated) {
        await write(
          db.prepare("UPDATE withdrawals SET customer_email_status = ?1, alert_status = 'pending' WHERE id = ?2 AND customer_email_status = ?3").bind(`final:${status}`.slice(0, 200), row.id, status)
        );
        report.customerFinal++;
        continue;
      }
      // Check the call budget BEFORE charging any quota. Never-attempted (pending) and deferred rows must pass the
      // quota; failed retries were already charged.
      if (budget < 1) {
        report.budgetExhausted = true;
        break;
      }
      if (!status.startsWith("failed:") && !(await mailQuotaAllows(env, row.customer_email, nowSec))) {
        await write(
          db.prepare("UPDATE withdrawals SET customer_email_status = 'deferred:rate_limit', customer_next_attempt_at = ?1 WHERE id = ?2").bind(nextQuotaWindow(nowSec), row.id)
        );
        continue;
      }
      spend(1);
      const res = await sendKeyed(env.RESEND_API_KEY, customerPayload(cfg, fromHeader, rowToContext(row)), row.reference_code, "customer");
      const attempts = Number(row.customer_email_attempts) + 1;
      await write(
        db
          .prepare("UPDATE withdrawals SET customer_email_status = ?1, customer_email_attempts = ?2, customer_next_attempt_at = ?3 WHERE id = ?4")
          .bind(res.status, attempts, res.ok ? 0 : nowSec + retryBackoff(attempts), row.id)
      );
      if (status.startsWith("deferred:") && res.ok) report.deferredSent++;
      else report.customer++;
    }

    // 2) Staff alerts for unacknowledged declarations: own outbox state, retried until sent (at-least-once,
    //    claimed with a conditional UPDATE so overlapping runs do not both send).
    for (const row of await select(
      `SELECT * FROM withdrawals WHERE alert_status = 'pending' OR alert_status LIKE 'failed:%'
           OR (alert_status LIKE 'sending:%' AND CAST(substr(alert_status, 9) AS INTEGER) < ?1)
         ORDER BY id LIMIT ?2`,
      nowSec - 600, // a claim older than 10 minutes means the run that took it died
      RETRY.batch
    )) {
      if (Number(row.alert_attempts) >= RETRY.alertMaxAttempts) {
        console.error(`ALERT DELIVERY EXHAUSTED for ${row.reference_code}: the consumer has no acknowledgement and staff could not be e-mailed.`);
        await write(db.prepare("UPDATE withdrawals SET alert_status = ?1 WHERE id = ?2").bind(`final:${row.alert_status}`.slice(0, 200), row.id));
        continue;
      }
      if (!spend(1)) break;
      const claim = await db
        .prepare("UPDATE withdrawals SET alert_status = ?1, alert_attempts = alert_attempts + 1 WHERE id = ?2 AND alert_status = ?3")
        .bind(`sending:${nowSec}`, row.id, row.alert_status)
        .run();
      if (Number(claim?.meta?.changes ?? 0) !== 1) continue;
      const c = rowToContext(row);
      const mail = buildAdminEmail(cfg, {
        ...c,
        shopifyStatus: row.shopify_sync_status,
        customerEmailStatus: row.customer_email_status,
        reason: "Az ügyfél automatikus átvételi elismervénye végleg nem ment ki.",
      });
      const res = await sendKeyed(env.RESEND_API_KEY, adminPayload(cfg, fromHeader, mail), c.referenceCode, "alert");
      await write(db.prepare("UPDATE withdrawals SET alert_status = ?1 WHERE id = ?2").bind(res.status.slice(0, 200), row.id));
      report.alerts++;
    }

    // 3) Shopify sync retries (pending = background work never finished, partial = note not written).
    for (const row of await select(
      `SELECT * FROM withdrawals WHERE (shopify_sync_status = 'pending' OR shopify_sync_status LIKE 'error:%' OR shopify_sync_status LIKE 'partial:%')
         AND shopify_sync_attempts < ?1 AND created_at BETWEEN ?2 AND ?3 ORDER BY id LIMIT ?4`,
      RETRY.shopifyMaxAttempts,
      minCreated,
      maxCreated,
      RETRY.batch
    )) {
      if (!spend(3)) break; // lookup + tagsAdd + orderUpdate
      const c = rowToContext(row);
      const status = await syncShopifyOrder(cfg, { orderNumber: c.data.order_number, customerEmail: c.data.customer_email, referenceCode: c.referenceCode, submittedAtLocal: c.submittedAtLocal });
      await write(db.prepare("UPDATE withdrawals SET shopify_sync_status = ?1, shopify_sync_attempts = shopify_sync_attempts + 1 WHERE id = ?2").bind(status, row.id));
      report.shopify++;
    }

    // 4) Internal notification retries.
    for (const row of await select(
      `SELECT * FROM withdrawals WHERE (admin_email_status = 'pending' OR admin_email_status LIKE 'failed:%')
         AND admin_email_attempts < ?1 AND created_at BETWEEN ?2 AND ?3 ORDER BY id LIMIT ?4`,
      RETRY.maxAttempts,
      minCreated,
      maxCreated,
      RETRY.batch
    )) {
      if (!spend(1)) break;
      const c = rowToContext(row);
      const mail = buildAdminEmail(cfg, { ...c, shopifyStatus: row.shopify_sync_status, customerEmailStatus: row.customer_email_status });
      const res = await sendKeyed(env.RESEND_API_KEY, adminPayload(cfg, fromHeader, mail), c.referenceCode, "admin");
      await write(db.prepare("UPDATE withdrawals SET admin_email_status = ?1, admin_email_attempts = admin_email_attempts + 1 WHERE id = ?2").bind(res.status, row.id));
      report.admin++;
    }

    // 5) Finalise exhausted or expired admin / Shopify work INDEPENDENTLY (one never cancels the other), visibly.
    for (const row of await select(
      `SELECT id, reference_code, admin_email_status FROM withdrawals
         WHERE (admin_email_status = 'pending' OR admin_email_status LIKE 'failed:%') AND (admin_email_attempts >= ?1 OR created_at < ?2) LIMIT ?3`,
      RETRY.maxAttempts,
      minCreated,
      RETRY.batch
    )) {
      console.error(`Staff notification for ${row.reference_code} could not be delivered: ${row.admin_email_status}`);
      await write(db.prepare("UPDATE withdrawals SET admin_email_status = ?1 WHERE id = ?2 AND admin_email_status = ?3").bind(`final:${row.admin_email_status}`.slice(0, 200), row.id, row.admin_email_status));
    }
    for (const row of await select(
      `SELECT id, reference_code, shopify_sync_status FROM withdrawals
         WHERE (shopify_sync_status = 'pending' OR shopify_sync_status LIKE 'error:%' OR shopify_sync_status LIKE 'partial:%')
           AND (shopify_sync_attempts >= ?1 OR created_at < ?2) LIMIT ?3`,
      RETRY.shopifyMaxAttempts,
      minCreated,
      RETRY.batch
    )) {
      console.warn(`Shopify sync for ${row.reference_code} gave up: ${row.shopify_sync_status} (the declaration is recorded; tag the order manually if needed)`);
      await write(db.prepare("UPDATE withdrawals SET shopify_sync_status = ?1 WHERE id = ?2 AND shopify_sync_status = ?3").bind(`final:${row.shopify_sync_status}`.slice(0, 200), row.id, row.shopify_sync_status));
    }
  }

  // 6) Housekeeping & data minimisation.
  await write(db.prepare("DELETE FROM rate_limits WHERE window_start < ?1").bind(nowSec - 86400));
  await write(db.prepare("UPDATE withdrawals SET ip_hash = '' WHERE ip_hash != '' AND created_at < ?1").bind(nowSec - IP_HASH_TTL_SECONDS));
  if (cfg.retentionDays > 0) {
    await write(db.prepare("DELETE FROM withdrawals WHERE created_at < ?1").bind(nowSec - cfg.retentionDays * 86400));
  }
  if (report.dbErrors > 0) throw new Error(`maintenance finished with ${report.dbErrors} failed database write(s)`);
  return report;
}

/* ------------------------------------------------------------------------------------------------
 * Entry points
 * ---------------------------------------------------------------------------------------------- */

const API_ROUTES = new Set(["/api/withdrawal/prepare", "/api/withdrawal/confirm"]);

async function route(request, env, ctx, origin, reqOrigin) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return origin ? preflightResponse(origin) : new Response(null, { status: 403 });
  }

  const cfg = readConfig(env);
  if (url.pathname === "/health") {
    if (request.method !== "GET") return jsonResponse({ ok: false, error: MSG.methodNotAllowed }, 405, origin, { Allow: "GET" });
    return jsonResponse(
      { ok: cfg.ok, version: VERSION, missing: cfg.missing, turnstile: cfg.turnstile, shopify: Boolean(cfg.shopify.domain && cfg.shopify.token) },
      cfg.ok ? 200 : 503,
      origin
    );
  }

  if (!API_ROUTES.has(url.pathname)) return jsonResponse({ ok: false, error: MSG.notFound }, 404, origin);
  if (request.method !== "POST") return jsonResponse({ ok: false, error: MSG.methodNotAllowed }, 405, origin, { Allow: "POST, OPTIONS" });

  // A browser on a foreign site always sends Origin; reject it. (CORS is not authentication: non-browser
  // clients are handled by rate limits, Turnstile and the e-mail quotas.)
  if (reqOrigin && !origin) return jsonResponse({ ok: false, error: MSG.forbiddenOrigin }, 403, "");
  if (!cfg.ok) {
    console.error("configuration incomplete:", cfg.missing.join(", "));
    return jsonResponse({ ok: false, error: MSG.config, reason: "config" }, 503, origin);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "";
  const net = { ip, ipHash: await hashScoped(env.HMAC_SECRET, "ip", ip || "unknown"), nowSec: Math.floor(Date.now() / 1000) };

  if (url.pathname === "/api/withdrawal/prepare") return handlePrepare(request, env, cfg, origin, net);
  return handleConfirm(request, env, ctx, cfg, origin, net);
}

export async function handleFetch(request, env, ctx) {
  const reqOrigin = request.headers.get("Origin") || "";
  const origin = resolveCorsOrigin(reqOrigin, env?.ALLOWED_ORIGIN);
  try {
    return await route(request, env, ctx, origin, reqOrigin);
  } catch (err) {
    console.error("unhandled error:", String(err?.stack || err?.message || err));
    return jsonResponse({ ok: false, error: MSG.unexpected }, 500, origin);
  }
}

export async function handleScheduled(_event, env, ctx) {
  // Errors are logged AND re-thrown so the cron invocation is reported as failed in Cloudflare.
  const job = runMaintenance(env).catch((err) => {
    console.error("maintenance failed:", String(err?.stack || err?.message || err));
    throw err;
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(job);
  else await job;
}

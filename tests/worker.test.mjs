import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { runMaintenance, LIMITS, RETRY, IP_HASH_TTL_SECONDS } from "../worker/src/core.js";
import { makeEnv, makeCtx, installFetchMock, request, validPayload } from "./harness.mjs";

let mock;
beforeEach(() => {
  mock = installFetchMock();
});
afterEach(() => mock.restore());

async function call(env, req, ctx = makeCtx()) {
  const res = await worker.fetch(req, env, ctx);
  await ctx.settle();
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  return { res, status: res.status, json, text };
}

async function prepare(env, payload = validPayload, opts = {}) {
  return call(env, request("/api/withdrawal/prepare", { body: payload, ...opts }));
}

async function confirm(env, token, opts = {}) {
  return call(env, request("/api/withdrawal/confirm", { body: { confirm_token: token }, ...opts }));
}

const rows = (env) => env.DB.raw.prepare("SELECT * FROM withdrawals ORDER BY id").all();

test("CORS preflight: 204 without body, CORS headers for allowed origin; 403 otherwise", async () => {
  const env = makeEnv();
  const ok = await call(env, request("/api/withdrawal/prepare", { method: "OPTIONS" }));
  assert.equal(ok.status, 204);
  assert.equal(ok.text, "");
  assert.equal(ok.res.headers.get("access-control-allow-origin"), "https://shop.example");
  assert.match(ok.res.headers.get("access-control-allow-methods"), /POST/);
  const bad = await call(env, request("/api/withdrawal/prepare", { method: "OPTIONS", origin: "https://evil.example" }));
  assert.equal(bad.status, 403);
});

test("foreign browser origin is rejected; unknown route 404; wrong method 405", async () => {
  const env = makeEnv();
  assert.equal((await prepare(env, validPayload, { origin: "https://evil.example" })).status, 403);
  assert.equal((await call(env, request("/nope", { method: "GET" }))).status, 404);
  const wrong = await call(env, request("/api/withdrawal/prepare", { method: "GET" }));
  assert.equal(wrong.status, 405);
  assert.match(wrong.res.headers.get("allow"), /POST/);
});

test("/health reports missing configuration names without secrets", async () => {
  const good = await call(makeEnv(), request("/health", { method: "GET" }));
  assert.equal(good.status, 200);
  assert.equal(good.json.ok, true);
  const bad = await call(makeEnv({ RESEND_API_KEY: "", FROM_EMAIL: "" }), request("/health", { method: "GET" }));
  assert.equal(bad.status, 503);
  assert.deepEqual(bad.json.missing, ["FROM_EMAIL", "RESEND_API_KEY"]);
  assert.equal(bad.text.includes("a".repeat(64)), false, "secret never echoed");
});

test("incomplete configuration fails closed with an e-mail fallback message", async () => {
  const r = await prepare(makeEnv({ ADMIN_NOTIFY_EMAIL: "" }));
  assert.equal(r.status, 503);
  assert.equal(r.json.reason, "config");
});

test("happy path: prepare → confirm records once, sends acknowledgement + admin notification", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  assert.equal(p.status, 200);
  assert.equal(p.json.summary.items_description, "Teljes rendelés");
  const c = await confirm(env, p.json.confirm_token);
  assert.equal(c.status, 200);
  assert.match(c.json.reference_code, /^EL-\d{8}-[0-9A-F]{8}$/);
  assert.equal(c.json.email_sent, true);
  assert.equal(c.json.email_deferred, false);

  const [row] = rows(env);
  assert.equal(row.reference_code, c.json.reference_code);
  assert.match(row.token_id, /^[a-f0-9]{32}$/);
  assert.match(row.customer_email_status, /^sent:/);
  assert.match(row.admin_email_status, /^sent:/);
  assert.equal(row.shopify_sync_status, "disabled");
  assert.notEqual(row.ip_hash, "");

  const mails = mock.mails();
  assert.equal(mails.length, 2);
  const customer = mails.find((m) => m.body.to[0] === "anna@example.hu");
  const admin = mails.find((m) => m.body.to[0] === "admin@shop.example");
  assert.match(customer.headers["idempotency-key"], new RegExp(`^${row.reference_code}:customer:[0-9a-f]{16}$`));
  assert.equal(customer.body.reply_to, "hello@shop.example");
  assert.equal(customer.body.from, "Minta Bolt <elallas@send.shop.example>");
  assert.ok(customer.body.text.includes(row.reference_code) && customer.body.text.includes(row.submitted_at_local));
  assert.equal(admin.body.reply_to, undefined, "no consumer-controlled reply-to on the internal mail");
});

test("confirmation from a different IP (Wi-Fi → mobile, IPv4 ↔ IPv6) still works", async () => {
  const env = makeEnv();
  const p = await prepare(env, validPayload, { ip: "203.0.113.10" });
  const c = await confirm(env, p.json.confirm_token, { ip: "2001:db8::42" });
  assert.equal(c.status, 200);
  assert.equal(rows(env).length, 1);
});

test("repeated confirmation is idempotent: same receipt, no second record, no second e-mail", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  const first = await confirm(env, p.json.confirm_token);
  const again = await confirm(env, p.json.confirm_token);
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.reference_code, first.json.reference_code);
  assert.equal(again.json.email_sent, true);
  assert.equal(rows(env).length, 1);
  assert.equal(mock.mails().length, 2);
});

test("a failed insert does NOT consume the token; the consumer can simply retry", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  env.DB.failNext.push("INSERT INTO withdrawals");
  const failed = await confirm(env, p.json.confirm_token);
  assert.equal(failed.status, 503);
  assert.equal(failed.json.reason, "save_failed");
  assert.equal(rows(env).length, 0);
  const retry = await confirm(env, p.json.confirm_token);
  assert.equal(retry.status, 200);
  assert.equal(retry.json.replayed, undefined);
  assert.equal(rows(env).length, 1);
});

test("a reference-code collision is retried transparently", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  const realGRV = crypto.getRandomValues.bind(crypto);
  let calls = 0;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Budapest", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).replace(/-/g, "");
  env.DB.raw
    .prepare("INSERT INTO withdrawals (reference_code, submitted_at_utc, submitted_at_local, customer_name, customer_email, order_number, items_description, created_at) VALUES (?, 'x', 'x', 'x', 'x', 'x', 'x', 0)")
    .run(`EL-${day}-00000000`);
  crypto.getRandomValues = (buf) => {
    calls++;
    return calls === 1 ? buf.fill(0) : realGRV(buf);
  };
  try {
    const c = await confirm(env, p.json.confirm_token);
    assert.equal(c.status, 200);
    assert.notEqual(c.json.reference_code, `EL-${day}-00000000`);
    assert.equal(rows(env).length, 2);
  } finally {
    crypto.getRandomValues = realGRV;
  }
});

test("invalid and expired tokens are rejected with a reason", async () => {
  const env = makeEnv();
  const bad = await confirm(env, "abc.def");
  assert.equal(bad.status, 400);
  assert.equal(bad.json.reason, "invalid_signature");
  const p = await prepare(env);
  const realNow = Date.now;
  Date.now = () => realNow() + 16 * 60 * 1000;
  try {
    const expired = await confirm(env, p.json.confirm_token);
    assert.equal(expired.status, 400);
    assert.equal(expired.json.reason, "expired");
  } finally {
    Date.now = realNow;
  }
});

test("per-recipient e-mail quota never blocks the declaration: it is recorded, e-mail deferred, staff alerted", async () => {
  const env = makeEnv();
  for (let i = 0; i < LIMITS.mailRecipient.max; i++) {
    const p = await prepare(env, { ...validPayload, order_number: `#20${i}` }, { ip: `192.0.2.${i + 1}` });
    assert.equal((await confirm(env, p.json.confirm_token, { ip: `192.0.2.${i + 1}` })).json.email_sent, true);
  }
  const p = await prepare(env, { ...validPayload, order_number: "#999" }, { ip: "198.51.100.9" });
  const c = await confirm(env, p.json.confirm_token, { ip: "198.51.100.9" });
  assert.equal(c.status, 200, "the real consumer can still withdraw");
  assert.equal(c.json.email_sent, false);
  assert.equal(c.json.email_deferred, true);
  const last = rows(env).at(-1);
  assert.equal(last.customer_email_status, "deferred:rate_limit");
  const alert = mock.mails().find((m) => m.body.to[0] === "admin@shop.example" && m.body.subject.includes(last.reference_code));
  assert.ok(alert.body.subject.startsWith("[KÉZI TEENDŐ]"));
});

test("replays do not consume the victim's e-mail quota", async () => {
  const env = makeEnv();
  const p = await prepare(env, { ...validPayload, customer_email: "victim@example.hu" });
  for (let i = 0; i < 10; i++) await confirm(env, p.json.confirm_token);
  const p2 = await prepare(env, { ...validPayload, customer_email: "victim@example.hu", order_number: "#2" });
  const c2 = await confirm(env, p2.json.confirm_token);
  assert.equal(c2.json.email_sent, true);
});

test("global hourly e-mail cap", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO rate_limits (bucket_key, window_start, hit_count) VALUES (?, ?, ?)").run(
    `mail-all:global:${Math.floor(Date.now() / 1000) - (Math.floor(Date.now() / 1000) % LIMITS.mailGlobal.window)}`,
    0,
    LIMITS.mailGlobal.max
  );
  const p = await prepare(env);
  const c = await confirm(env, p.json.confirm_token);
  assert.equal(c.status, 200);
  assert.equal(c.json.email_deferred, true);
});

test("prepare rate limit per IP", async () => {
  const env = makeEnv();
  let last;
  for (let i = 0; i <= LIMITS.prepareIp.max; i++) last = await prepare(env, validPayload, { ip: "198.51.100.200" });
  assert.equal(last.status, 429);
  assert.equal((await prepare(env, validPayload, { ip: "198.51.100.201" })).status, 200, "other IPs unaffected");
});

test("honeypot, validation errors, oversized and malformed bodies", async () => {
  const env = makeEnv();
  assert.equal((await prepare(env, { ...validPayload, website: "http://spam" })).status, 400);
  const v = await prepare(env, { customer_name: "", customer_email: "x", order_number: "" });
  assert.equal(v.status, 422);
  assert.ok(v.json.errors.customer_email);
  const big = await call(env, request("/api/withdrawal/prepare", { raw: JSON.stringify({ ...validPayload, note: "x".repeat(20000) }) }));
  assert.equal(big.status, 413);
  const malformed = await call(env, request("/api/withdrawal/prepare", { raw: "{not json" }));
  assert.equal(malformed.status, 400);
  const arr = await call(env, request("/api/withdrawal/prepare", { raw: "[1,2]" }));
  assert.equal(arr.status, 400);
});

test("Turnstile is verified only after validation, and failures are reported", async () => {
  const env = makeEnv({ TURNSTILE_SECRET_KEY: "ts_secret" });
  await prepare(env, { ...validPayload, customer_email: "bad" });
  assert.equal(mock.calls.filter((c) => c.url.includes("challenges")).length, 0, "invalid form does not burn the Turnstile token");
  mock.restore();
  mock = installFetchMock({ turnstile: (_c, json) => json({ success: false }) });
  const r = await prepare(env, { ...validPayload, turnstile_token: "tok" });
  assert.equal(r.status, 400);
  assert.equal(r.json.reason, "turnstile");
  mock.restore();
  mock = installFetchMock();
  const ok = await prepare(env, { ...validPayload, turnstile_token: "tok" });
  assert.equal(ok.status, 200);
  const verifyCall = mock.calls.find((c) => c.url.includes("challenges"));
  assert.equal(verifyCall.body.secret, "ts_secret");
  assert.equal(verifyCall.body.remoteip, "203.0.113.10");
});

test("links in free text never reach the e-mail sent to an arbitrary recipient", async () => {
  const env = makeEnv();
  const p = await prepare(env, { ...validPayload, customer_email: "target@victim.hu", items_description: "Fiókja zárolva, igazolja: https://evil.example/login" });
  await confirm(env, p.json.confirm_token);
  const mail = mock.mails().find((m) => m.body.to[0] === "target@victim.hu");
  assert.equal(mail.body.text.includes("evil.example"), false);
  assert.equal(mail.body.html.includes("evil.example"), false);
});

test("Resend failure: declaration stays recorded, consumer is told, cron retries with the same idempotency key", async () => {
  const env = makeEnv();
  mock.restore();
  mock = installFetchMock({ resend: (call, json) => (call.body.to[0] === "anna@example.hu" ? json({ message: "down" }, 500) : json({ id: "re_admin" })) });
  const p = await prepare(env);
  const c = await confirm(env, p.json.confirm_token);
  assert.equal(c.status, 200);
  assert.equal(c.json.email_sent, false);
  assert.equal(c.json.email_deferred, false);
  let [row] = rows(env);
  assert.match(row.customer_email_status, /^failed:500/);
  assert.ok(mock.mails().find((m) => m.body.to[0] === "admin@shop.example").body.text.includes("automatikus újrapróbálás"));

  const firstKey = mock.mails().find((m) => m.body.to[0] === "anna@example.hu").headers["idempotency-key"];
  mock.restore();
  mock = installFetchMock();
  const report = await runMaintenance(env, Number(row.created_at) + RETRY.minAgeSeconds + 1);
  assert.equal(report.customer, 1);
  [row] = rows(env);
  assert.match(row.customer_email_status, /^sent:/);
  assert.equal(row.customer_email_attempts, 2);
  assert.equal(mock.mails()[0].headers["idempotency-key"], firstKey, "same payload → same key (no duplicate if the first send was accepted)");
});

test("cron gives up after max attempts and alerts staff exactly once", async () => {
  const env = makeEnv();
  mock.restore();
  mock = installFetchMock({ resend: (call, json) => (call.body.to[0] === "anna@example.hu" ? json({ message: "down" }, 500) : json({ id: "re_admin" })) });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  let t = Number(rows(env)[0].created_at) + RETRY.minAgeSeconds + 1;
  for (let i = 0; i < RETRY.maxAttempts + 2; i++, t += 6 * 3600 + 1) await runMaintenance(env, t); // past every backoff step
  const [row] = rows(env);
  assert.match(row.customer_email_status, /^final:failed:500/);
  assert.match(row.alert_status, /^sent:/);
  const alerts = mock.mails().filter((m) => m.body.to[0] === "admin@shop.example" && m.body.subject.startsWith("[KÉZI TEENDŐ]"));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].headers["idempotency-key"], new RegExp(`^${row.reference_code}:alert:`));
});

test("cron finishes background work that never ran (pending admin e-mail and Shopify sync)", async () => {
  const env = makeEnv({ SHOPIFY_STORE_DOMAIN: "shop.myshopify.com", SHOPIFY_ADMIN_TOKEN: "shpat_x" });
  const p = await prepare(env);
  // Simulate a Worker killed after responding: the Shopify call never returns, so the background never finishes.
  mock.restore();
  mock = installFetchMock({ shopify: () => new Promise(() => {}) });
  const res = await worker.fetch(request("/api/withdrawal/confirm", { body: { confirm_token: p.json.confirm_token } }), env, { waitUntil() {} });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  mock.restore();
  mock = installFetchMock();
  let [row] = rows(env);
  assert.equal(row.admin_email_status, "pending");
  assert.equal(row.shopify_sync_status, "pending");
  await runMaintenance(env, Number(row.created_at) + RETRY.minAgeSeconds + 1);
  [row] = rows(env);
  assert.equal(row.shopify_sync_status, "unmatched");
  assert.match(row.admin_email_status, /^sent:/);
});

test("Shopify: exact order name + e-mail match → tagsAdd + note; other orders are never touched", async () => {
  const env = makeEnv({ SHOPIFY_STORE_DOMAIN: "shop.myshopify.com", SHOPIFY_ADMIN_TOKEN: "shpat_x", SHOPIFY_API_VERSION: "2026-04" });
  mock.restore();
  mock = installFetchMock({
    shopify: (call, json) => {
      const q = call.body.query;
      if (q.includes("FindOrder")) {
        return json({
          data: {
            orders: {
              edges: [
                { node: { id: "gid://shopify/Order/1", name: "#10011", email: "anna@example.hu", note: "" } },
                { node: { id: "gid://shopify/Order/2", name: "#1001", email: "other@example.hu", note: "" } },
                { node: { id: "gid://shopify/Order/3", name: "#1001", email: "ANNA@example.hu", note: "régi" } },
              ],
            },
          },
        });
      }
      if (q.includes("tagsAdd")) return json({ data: { tagsAdd: { node: { id: call.body.variables.id }, userErrors: [] } } });
      if (q.includes("orderUpdate")) return json({ data: { orderUpdate: { order: { id: call.body.variables.input.id }, userErrors: [] } } });
      return json({ errors: [{ message: "unexpected" }] });
    },
  });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  const [row] = rows(env);
  assert.equal(row.shopify_sync_status, "matched:#1001");
  const shopifyCalls = mock.calls.filter((c) => c.url.includes("/admin/api/"));
  assert.ok(shopifyCalls[0].url.includes("/admin/api/2026-04/graphql.json"));
  assert.equal(shopifyCalls[0].headers["x-shopify-access-token"], "shpat_x");
  assert.equal(shopifyCalls[0].body.variables.q, 'name:"#1001" OR name:"1001"');
  const tag = shopifyCalls.find((c) => c.body.query.includes("tagsAdd"));
  assert.equal(tag.body.variables.id, "gid://shopify/Order/3");
  assert.deepEqual(tag.body.variables.tags, ["elallas-bejelentve"]);
  const note = shopifyCalls.find((c) => c.body.query.includes("orderUpdate"));
  assert.ok(note.body.variables.input.note.startsWith("régi\n["));
  assert.ok(note.body.variables.input.note.includes(row.reference_code));
  const adminMail = mock.mails().find((m) => m.body.to[0] === "admin@shop.example");
  assert.ok(adminMail.body.text.includes("rendelésszám + e-mail egyezik"));
});

test("Shopify: GraphQL errors and injection attempts are handled safely", async () => {
  const env = makeEnv({ SHOPIFY_STORE_DOMAIN: "shop.myshopify.com", SHOPIFY_ADMIN_TOKEN: "shpat_x" });
  mock.restore();
  mock = installFetchMock({ shopify: (_c, json) => json({ errors: [{ message: "Throttled" }] }) });
  let p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  assert.equal(rows(env)[0].shopify_sync_status, "error:graphql_errors");

  for (const order of ["1001 OR email:victim@x.hu", "#10.01"]) {
    mock.restore();
    mock = installFetchMock();
    p = await prepare(env, { ...validPayload, order_number: order }, { ip: "198.51.100.3" });
    await confirm(env, p.json.confirm_token, { ip: "198.51.100.3" });
    assert.equal(mock.calls.filter((c) => c.url.includes("/admin/api/")).length, 0, `${order} is never sent to Shopify`);
    assert.equal(rows(env).at(-1).shopify_sync_status, "skipped:unsearchable_order");
  }
});

test("data minimisation: IP hashes are cleared after 30 days; optional retention purge", async () => {
  const env = makeEnv({ RETENTION_DAYS: "365" });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  const created = Number(rows(env)[0].created_at);
  await runMaintenance(env, created + IP_HASH_TTL_SECONDS + 1);
  assert.equal(rows(env)[0].ip_hash, "");
  assert.equal(rows(env).length, 1);
  await runMaintenance(env, created + 366 * 86400);
  assert.equal(rows(env).length, 0);
});

test("unhandled errors return JSON with CORS headers instead of a bare 500", async () => {
  const env = makeEnv();
  env.DB.failNext.push("INSERT INTO rate_limits");
  const r = await prepare(env);
  assert.equal(r.status, 500);
  assert.equal(r.res.headers.get("access-control-allow-origin"), "https://shop.example");
  assert.equal(r.json.ok, false);
});

test("index.js exports only the default handler (workerd rejects non-handler named exports)", async () => {
  const mod = await import("../worker/src/index.js");
  assert.deepEqual(Object.keys(mod), ["default"]);
  assert.equal(typeof mod.default.fetch, "function");
  assert.equal(typeof mod.default.scheduled, "function");
});


test("expired token for an already recorded declaration returns the receipt (no duplicate after a lost response)", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  const first = await confirm(env, p.json.confirm_token);
  const realNow = Date.now;
  Date.now = () => realNow() + 60 * 60 * 1000;
  try {
    const late = await confirm(env, p.json.confirm_token);
    assert.equal(late.status, 200);
    assert.equal(late.json.replayed, true);
    assert.equal(late.json.reference_code, first.json.reference_code);
  } finally {
    Date.now = realNow;
  }
  assert.equal(rows(env).length, 1);
});

test("replays do not consume the confirm IP quota", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  for (let i = 0; i < LIMITS.confirmIp.max + 5; i++) await confirm(env, p.json.confirm_token);
  const p2 = await prepare(env, { ...validPayload, order_number: "#2" });
  assert.equal((await confirm(env, p2.json.confirm_token)).status, 200);
});

test("maximum-length multibyte declaration works end to end", async () => {
  const env = makeEnv();
  const e = "😀";
  const payload = { customer_name: e.repeat(120), customer_email: "anna@example.hu", order_number: e.repeat(80), items_description: e.repeat(1000), note: e.repeat(1000) };
  const p = await prepare(env, payload);
  assert.equal(p.status, 200);
  const c = await confirm(env, p.json.confirm_token);
  assert.equal(c.status, 200);
  assert.equal(rows(env).length, 1);
});

test("deferred acknowledgement is sent automatically by the cron once the quota allows", async () => {
  const env = makeEnv();
  for (let i = 0; i < LIMITS.mailRecipient.max; i++) {
    const p = await prepare(env, { ...validPayload, order_number: `#30${i}` }, { ip: `192.0.2.${50 + i}` });
    await confirm(env, p.json.confirm_token, { ip: `192.0.2.${50 + i}` });
  }
  const p = await prepare(env, { ...validPayload, order_number: "#399" }, { ip: "192.0.2.99" });
  assert.equal((await confirm(env, p.json.confirm_token, { ip: "192.0.2.99" })).json.email_deferred, true);
  const deferred = rows(env).at(-1);
  const created = Number(deferred.created_at);
  const windowStart = created - (created % LIMITS.mailRecipient.window);
  // Same window (only checkable when the window does not end within minAgeSeconds): still deferred.
  if (created + RETRY.minAgeSeconds + 1 < windowStart + LIMITS.mailRecipient.window) {
    await runMaintenance(env, created + RETRY.minAgeSeconds + 1);
    assert.equal(rows(env).at(-1).customer_email_status, "deferred:rate_limit");
  }
  // Next hourly window: sent.
  const report = await runMaintenance(env, windowStart + LIMITS.mailRecipient.window + RETRY.minAgeSeconds + 1);
  assert.equal(report.deferredSent, 1);
  assert.match(rows(env).at(-1).customer_email_status, /^sent:/);
});

test("staff alert delivery is retried until it is sent (at-least-once, single success)", async () => {
  const env = makeEnv();
  mock.restore();
  let alertAttempts = 0;
  mock = installFetchMock({
    resend: (call, json) => {
      if (call.body.to[0] === "anna@example.hu") return json({ message: "down" }, 500);
      if (call.body.subject.startsWith("[KÉZI TEENDŐ]")) return ++alertAttempts === 1 ? json({ message: "down" }, 503) : json({ id: "re_alert" });
      return json({ id: "re_admin" });
    },
  });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  let t = Number(rows(env)[0].created_at) + RETRY.minAgeSeconds + 1;
  for (let i = 0; i < RETRY.maxAttempts + 4; i++, t += 6 * 3600 + 1) await runMaintenance(env, t);
  const [row] = rows(env);
  assert.match(row.alert_status, /^sent:re_alert/);
  assert.equal(row.alert_attempts, 2);
  assert.equal(alertAttempts, 2);
});

test("a stale alert claim (run died mid-send) is picked up again", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  const created = Number(rows(env)[0].created_at);
  env.DB.raw.prepare("UPDATE withdrawals SET customer_email_status = 'final:failed:x', alert_status = ?, alert_attempts = 1").run(`sending:${created}`);
  await runMaintenance(env, created + 120);
  assert.equal(rows(env)[0].alert_status, `sending:${created}`, "fresh claim is left alone");
  await runMaintenance(env, created + 601);
  assert.match(rows(env)[0].alert_status, /^sent:/);
});

test("Shopify note failure is retried by the cron without duplicating the note line", async () => {
  const env = makeEnv({ SHOPIFY_STORE_DOMAIN: "shop.myshopify.com", SHOPIFY_ADMIN_TOKEN: "shpat_x" });
  let note = "régi";
  let updates = 0;
  const shopify = (call, json) => {
    const q = call.body.query;
    if (q.includes("FindOrder")) return json({ data: { orders: { edges: [{ node: { id: "gid://shopify/Order/9", name: "#1001", email: "anna@example.hu", note } }] } } });
    if (q.includes("tagsAdd")) return json({ data: { tagsAdd: { node: { id: "gid://shopify/Order/9" }, userErrors: [] } } });
    if (q.includes("orderUpdate")) {
      updates++;
      if (updates === 1) return json({ data: { orderUpdate: { order: null, userErrors: [{ message: "busy" }] } } });
      note = call.body.variables.input.note;
      return json({ data: { orderUpdate: { order: { id: "gid://shopify/Order/9" }, userErrors: [] } } });
    }
    return json({ errors: [{ message: "?" }] });
  };
  mock.restore();
  mock = installFetchMock({ shopify });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  let [row] = rows(env);
  assert.equal(row.shopify_sync_status, "partial:#1001:note_failed");
  assert.ok(mock.mails().find((m) => m.body.to[0] === "admin@shop.example").body.text.includes("rendelésszám + e-mail egyezik"));
  await runMaintenance(env, Number(row.created_at) + RETRY.minAgeSeconds + 1);
  [row] = rows(env);
  assert.equal(row.shopify_sync_status, "matched:#1001");
  assert.equal(note.split(row.reference_code).length - 1, 1, "note line appended exactly once");
  await runMaintenance(env, Number(row.created_at) + RETRY.minAgeSeconds + 100);
  assert.equal(note.split(row.reference_code).length - 1, 1);
});

test("one cron run stays within the external-call budget", async () => {
  const env = makeEnv();
  const now = Math.floor(Date.now() / 1000);
  const ins = env.DB.raw.prepare(
    `INSERT INTO withdrawals (reference_code, token_id, submitted_at_utc, submitted_at_local, customer_name, customer_email, order_number, items_description,
       customer_email_status, customer_email_attempts, admin_email_status, created_at) VALUES (?, ?, 'x', 'x', 'Anna', ?, '#1', 'Teljes rendelés', 'failed:500:x', 1, 'failed:500:x', ?)`
  );
  for (let i = 0; i < 60; i++) ins.run(`EL-20260101-${String(i).padStart(8, "0")}`, `${"0".repeat(30)}${String(i).padStart(2, "0")}`, `u${i}@example.hu`, now - 1000);
  const report = await runMaintenance(env, now);
  assert.ok(mock.calls.length <= RETRY.cronExternalBudget, `${mock.calls.length} external calls`);
  assert.equal(report.budgetExhausted, true);
  const untouched = env.DB.raw.prepare("SELECT COUNT(*) AS n FROM withdrawals WHERE customer_email_attempts = 1").get().n;
  assert.ok(untouched > 0, "rows beyond the budget keep their attempt count");
});

test("cron failures surface to the platform (waitUntil promise rejects)", async () => {
  const env = makeEnv();
  env.DB.failNext.push("SELECT * FROM withdrawals WHERE (customer_email_status");
  const ctx = makeCtx();
  await worker.scheduled({ cron: "*/10 * * * *" }, env, ctx);
  await assert.rejects(ctx.settle());
});


test("an exhausted Shopify sync never cancels a still-pending staff notification", async () => {
  const env = makeEnv({ SHOPIFY_STORE_DOMAIN: "shop.myshopify.com", SHOPIFY_ADMIN_TOKEN: "shpat_x" });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  const created = Number(rows(env)[0].created_at);
  env.DB.raw.prepare("UPDATE withdrawals SET shopify_sync_status = 'error:http_500', shopify_sync_attempts = ?, admin_email_status = 'failed:500:x', admin_email_attempts = 1").run(RETRY.shopifyMaxAttempts);
  await runMaintenance(env, created + RETRY.minAgeSeconds + 1);
  const [row] = rows(env);
  assert.equal(row.shopify_sync_status, "final:error:http_500");
  assert.match(row.admin_email_status, /^sent:/, "the staff notification is still retried and delivered");
});

test("a stale claim on the last alert attempt is finalised and logged, not stuck", async () => {
  const env = makeEnv();
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  const created = Number(rows(env)[0].created_at);
  env.DB.raw.prepare("UPDATE withdrawals SET customer_email_status = 'final:failed:x', alert_status = ?, alert_attempts = ?").run(`sending:${created}`, RETRY.alertMaxAttempts);
  const errors = [];
  const realError = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    await runMaintenance(env, created + 601);
  } finally {
    console.error = realError;
  }
  assert.equal(rows(env)[0].alert_status, `final:sending:${created}`);
  assert.ok(errors.some((e) => e.includes("ALERT DELIVERY EXHAUSTED")));
});

test("quota-blocked rows are parked until the next quota window and cannot starve other recipients", async () => {
  for (const status of ["deferred:rate_limit", "pending"]) {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const ins = env.DB.raw.prepare(
      `INSERT INTO withdrawals (reference_code, token_id, submitted_at_utc, submitted_at_local, customer_name, customer_email, order_number, items_description,
         customer_email_status, admin_email_status, created_at) VALUES (?, ?, 'x', 'x', 'Anna', ?, '#1', 'Teljes rendelés', ?, 'sent:x', ?)`
    );
    for (let i = 0; i < 40; i++) ins.run(`EL-20260101-A${String(i).padStart(7, "0")}`, `a${String(i).padStart(31, "0")}`, "victim@example.hu", status, now - 1000 - i);
    ins.run("EL-20260101-B0000000", `b${"0".repeat(31)}`, "other@example.hu", status, now - 900);
    await runMaintenance(env, now); // fills the batch with victim rows: 3 sent (quota), the rest parked
    await runMaintenance(env, now + 600); // next run: parked rows are not due, the other recipient is served
    const other = env.DB.raw.prepare("SELECT customer_email_status FROM withdrawals WHERE customer_email = 'other@example.hu'").get();
    assert.match(other.customer_email_status, /^sent:/, `${status}: other recipient served`);
    const victimSent = env.DB.raw.prepare("SELECT COUNT(*) AS n FROM withdrawals WHERE customer_email = 'victim@example.hu' AND customer_email_status LIKE 'sent:%'").get().n;
    assert.equal(victimSent, LIMITS.mailRecipient.max, `${status}: the blocked address stays within its quota`);
    const parked = env.DB.raw.prepare("SELECT MIN(customer_next_attempt_at) AS t FROM withdrawals WHERE customer_email = 'victim@example.hu' AND customer_email_status = 'deferred:rate_limit'").get().t;
    assert.ok(parked > now, "parked until the next quota window");
  }
});

test("failed acknowledgements back off exponentially", async () => {
  const env = makeEnv();
  mock.restore();
  mock = installFetchMock({ resend: (call, json) => (call.body.to[0] === "anna@example.hu" ? json({ message: "down" }, 500) : json({ id: "re_admin" })) });
  const p = await prepare(env);
  await confirm(env, p.json.confirm_token);
  let row = rows(env)[0];
  const created = Number(row.created_at);
  assert.equal(Number(row.customer_next_attempt_at), created + RETRY.minAgeSeconds, "first retry after 5 minutes");
  await runMaintenance(env, created + RETRY.minAgeSeconds + 1);
  row = rows(env)[0];
  assert.equal(row.customer_email_attempts, 2);
  assert.equal(Number(row.customer_next_attempt_at), created + RETRY.minAgeSeconds + 1 + 2 * RETRY.minAgeSeconds, "then 10 minutes");
  await runMaintenance(env, created + RETRY.minAgeSeconds + 60);
  assert.equal(rows(env)[0].customer_email_attempts, 2, "not retried before it is due");
});

test("a failed database write makes the cron run fail after finishing its work", async () => {
  const env = makeEnv();
  env.DB.failNext.push("DELETE FROM rate_limits");
  await assert.rejects(runMaintenance(env), /failed database write/);
});

// Test harness: a D1-compatible adapter over node:sqlite, a scriptable fetch mock and a waitUntil context.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export function makeD1(schemaSql) {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const d1 = {
    raw: db,
    failNext: [], // array of SQL substrings: the next statement containing it throws once
    prepare(sql) {
      let args = [];
      const failIdx = d1.failNext.findIndex((frag) => sql.includes(frag));
      const shouldFail = failIdx !== -1;
      if (shouldFail) d1.failNext.splice(failIdx, 1);
      const boom = () => {
        throw new Error("D1_ERROR: simulated transient failure");
      };
      const stmt = {
        bind(...a) {
          args = a;
          return stmt;
        },
        async run() {
          if (shouldFail) boom();
          const r = db.prepare(sql).run(...args);
          return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        },
        async first(col) {
          if (shouldFail) boom();
          const row = db.prepare(sql).get(...args);
          return row ? (col ? row[col] : { ...row }) : null;
        },
        async all() {
          if (shouldFail) boom();
          return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })) };
        },
      };
      return stmt;
    },
  };
  return d1;
}

export const schemaSql = readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8");

/**
 * Scriptable fetch mock. `routes` decide responses; every call is recorded with parsed JSON body and headers.
 */
export function installFetchMock(routes = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    let body = init.body;
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    else if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        /* keep string */
      }
    }
    const call = { url: u, headers, body };
    calls.push(call);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
    if (u.startsWith("https://api.resend.com")) return routes.resend ? routes.resend(call, json) : json({ id: `re_${calls.length}` });
    if (u.includes("challenges.cloudflare.com")) return routes.turnstile ? routes.turnstile(call, json) : json({ success: true });
    if (u.includes("/admin/api/")) return routes.shopify ? routes.shopify(call, json) : json({ data: { orders: { edges: [] } } });
    throw new Error(`unexpected fetch to ${u}`);
  };
  return {
    calls,
    mails: () => calls.filter((c) => c.url.startsWith("https://api.resend.com")),
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

export function makeEnv(overrides = {}) {
  return {
    DB: makeD1(schemaSql),
    HMAC_SECRET: "a".repeat(64),
    ALLOWED_ORIGIN: "https://shop.example,https://www.shop.example",
    FROM_EMAIL: "elallas@send.shop.example",
    REPLY_TO_EMAIL: "hello@shop.example",
    ADMIN_NOTIFY_EMAIL: "admin@shop.example",
    RESEND_API_KEY: "re_test_key",
    STORE_NAME: "Minta Bolt",
    COMPANY_NAME: "Minta Kft.",
    COMPANY_ADDRESS: "1234 Budapest, Minta utca 1.",
    RETURN_ADDRESS: "1111 Budapest, Raktár utca 2.",
    TERMS_URL: "https://shop.example/policies/terms-of-service",
    ...overrides,
  };
}

export function makeCtx() {
  const pending = [];
  return { pending, waitUntil: (p) => pending.push(p), settle: () => Promise.all(pending.splice(0)) };
}

export function request(path, { method = "POST", body, origin = "https://shop.example", ip = "203.0.113.10", headers = {}, raw } = {}) {
  const h = { "Content-Type": "application/json", "CF-Connecting-IP": ip, ...headers };
  if (origin) h.Origin = origin;
  const init = { method, headers: h };
  if (raw !== undefined) init.body = raw;
  else if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`https://api.shop.example${path}`, init);
}

export const validPayload = Object.freeze({
  customer_name: "Kovács Anna",
  customer_email: "anna@example.hu",
  order_number: "#1001",
  items_description: "",
  note: "",
});

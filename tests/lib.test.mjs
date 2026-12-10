import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validatePayload,
  sanitizeSingleLine,
  stripLinks,
  URL_PLACEHOLDER,
  WHOLE_ORDER_TEXT,
  isValidEmail,
  signConfirmToken,
  verifyConfirmToken,
  generateReferenceCode,
  formatLocalTimestamp,
  resolveCorsOrigin,
  readConfig,
  shopifyOrderNameCandidates,
  shopifyOrderSearchQuery,
  buildCustomerEmail,
  buildAdminEmail,
  businessLabel,
  DEFAULT_SHOPIFY_API_VERSION,
  EMAIL_PLACEHOLDER,
  MAX_TOKEN_LENGTH,
  idempotencyKey,
} from "../worker/src/lib.js";

const cfg = readConfig({
  STORE_NAME: "Minta Bolt",
  COMPANY_NAME: "Minta Kft.",
  COMPANY_ADDRESS: "1234 Budapest, Minta utca 1.",
  RETURN_ADDRESS: "1111 Budapest, Raktár utca 2.",
  REPLY_TO_EMAIL: "hello@shop.example",
  ADMIN_NOTIFY_EMAIL: "admin@shop.example",
  TERMS_URL: "https://shop.example/aszf",
});

test("validatePayload: normalises a valid payload; items default to the whole order", () => {
  const res = validatePayload({ customer_name: "  Kovács   Anna \r\n", customer_email: "  Anna.Kovacs@Example.HU ", order_number: " #1042 ", items_description: "   ", note: "" });
  assert.equal(res.ok, true);
  assert.equal(res.data.customer_name, "Kovács Anna");
  assert.equal(res.data.customer_email, "anna.kovacs@example.hu");
  assert.equal(res.data.order_number, "#1042");
  assert.equal(res.data.items_description, WHOLE_ORDER_TEXT);
});

test("validatePayload: only name, contract identifier and e-mail are mandatory (22. § (1a))", () => {
  const res = validatePayload({ customer_name: "A", customer_email: "not-an-email", order_number: "" });
  assert.equal(res.ok, false);
  assert.deepEqual(Object.keys(res.errors).sort(), ["customer_email", "customer_name", "order_number"]);
  assert.equal(validatePayload({ customer_name: "Kiss Béla", customer_email: "b@example.hu", order_number: "2026.11.30, kanapé" }).ok, true, "any contract identifier is accepted");
});

test("links are stripped from every free-text field before confirmation (anti-phishing)", () => {
  const res = validatePayload({
    customer_name: "Anna www.evil.example",
    customer_email: "anna@example.hu",
    order_number: "#1 https://evil.example/x",
    items_description: "Sürgős: igazolja itt: https://evil.example/login?a=1 és http://x.y",
    note: "ftp://files.example/a",
  });
  for (const v of [res.data.customer_name, res.data.order_number, res.data.items_description, res.data.note]) {
    assert.equal(/https?:|ftp:|www\./i.test(v), false, v);
  }
  assert.ok(res.data.items_description.includes(URL_PLACEHOLDER));
  assert.equal(stripLinks("nincs link"), "nincs link");
});

test("bare hosts, IDN hosts and e-mail addresses are stripped; ordinary Hungarian text is not", () => {
  const strip = (v) => stripLinks(v);
  assert.equal(strip("Fiókja zárolva: evil.example/login"), `Fiókja zárolva: ${URL_PLACEHOLDER}`);
  assert.equal(strip("írjon ide: evil.hu"), `írjon ide: ${URL_PLACEHOLDER}`);
  assert.equal(strip("ügyfélszolgálat.hu"), URL_PLACEHOLDER);
  assert.equal(strip("WWW.Evil.Hu"), URL_PLACEHOLDER);
  assert.equal(strip("xn--80ak6aa92e.com"), URL_PLACEHOLDER);
  assert.equal(strip("írjon: support@evil.hu"), `írjon: ${EMAIL_PLACEHOLDER}`);
  assert.equal(strip("secure-login.bank"), URL_PLACEHOLDER, "uncommon IANA TLDs are covered");
  assert.equal(strip("example.рф"), URL_PLACEHOLDER, "Unicode TLDs are covered (IDNA)");
  assert.equal(strip("írjon: user@example.рф"), `írjon: ${EMAIL_PLACEHOLDER}`);
  assert.equal(strip("中国.中国/x"), URL_PLACEHOLDER);
  assert.equal(strip("example.भारत"), URL_PLACEHOLDER, "TLDs with combining marks (Devanagari)");
  assert.equal(strip("írjon: user@example.भारत"), `írjon: ${EMAIL_PLACEHOLDER}`);
  assert.equal(strip("stb.a\u0301gy és pl.Sze\u0301k"), "stb.ágy és pl.Szék", "decomposed Hungarian accents are normalised (NFC) and kept");
  assert.equal(strip("igazolás: secure-login.finance"), `igazolás: ${URL_PLACEHOLDER}`);
  for (const keep of ["Dr.Kiss Anna", "Anna B.Kovács", "Minta Bt.", "pl.Szék és stb.ágy", "Méret 2.5m, 1.ab3", "Minta Kft. 2 db", "3.ágyas", "#1001", "Nagy.Szabó Éva"]) {
    assert.equal(strip(keep), keep, keep);
  }
  assert.equal(validatePayload({ customer_name: "Anna", customer_email: "Anna@Example.HU", order_number: "#1" }).data.customer_email, "anna@example.hu", "the consumer's own address is kept");
});

test("largest valid declaration (all fields at max length, 4-byte UTF-8) fits the token limit", async () => {
  const emoji = "😀";
  const res = validatePayload({
    customer_name: emoji.repeat(200),
    customer_email: `${"a".repeat(240)}@example.hu`,
    order_number: emoji.repeat(200),
    items_description: emoji.repeat(2000),
    note: emoji.repeat(2000),
  });
  assert.equal(res.ok, true);
  const token = await signConfirmToken("s".repeat(64), { v: 1, tid: "cd".repeat(16), exp: 2e9, data: res.data });
  assert.ok(token.length < MAX_TOKEN_LENGTH, `token ${token.length} < ${MAX_TOKEN_LENGTH}`);
  assert.equal((await verifyConfirmToken("s".repeat(64), token, 1)).ok, true);
});

test("idempotency key is stable for the same payload and changes with it", async () => {
  const a = await idempotencyKey("EL-1", "admin", { subject: "x", text: "y" });
  assert.equal(a, await idempotencyKey("EL-1", "admin", { subject: "x", text: "y" }));
  assert.notEqual(a, await idempotencyKey("EL-1", "admin", { subject: "x", text: "z" }));
  assert.match(a, /^EL-1:admin:[0-9a-f]{16}$/);
});

test("sanitizeSingleLine strips CR/LF (header injection)", () => {
  const clean = sanitizeSingleLine("Test\r\nBcc: evil@attacker.com", 200);
  assert.equal(/[\r\n]/.test(clean), false);
});

test("isValidEmail rejects header-injection and malformed addresses", () => {
  assert.equal(isValidEmail("anna@example.hu"), true);
  for (const bad of ["a@b", "anna@example", "a b@example.hu", "a@example..hu", "anna@example.hu,b@x.hu", "<a@b.hu>", "a@.example.hu"]) {
    assert.equal(isValidEmail(bad), false, bad);
  }
});

test("confirm token: signature, expiry and tid format are enforced; no IP binding", async () => {
  const secret = "s".repeat(64);
  const now = 1765200000;
  const token = await signConfirmToken(secret, { v: 1, tid: "ab".repeat(16), exp: now + 900, data: { customer_name: "Teszt Elek" } });
  const ok = await verifyConfirmToken(secret, token, now + 60);
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.tid, "ab".repeat(16));
  const expired = await verifyConfirmToken(secret, token, now + 901);
  assert.equal(expired.reason, "expired");
  assert.equal(expired.payload.tid, "ab".repeat(16), "expired but authentic tokens still identify their declaration");
  const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
  assert.equal((await verifyConfirmToken(secret, tampered, now)).reason, "invalid_signature");
  assert.equal((await verifyConfirmToken("x".repeat(64), token, now)).reason, "invalid_signature", "other secret");
  const badTid = await signConfirmToken(secret, { tid: "short", exp: now + 900, data: {} });
  assert.equal((await verifyConfirmToken(secret, badTid, now)).reason, "missing_claims");
  assert.equal((await verifyConfirmToken(secret, "x".repeat(9000), now)).reason, "invalid_format");
});

test("reference code: EL-YYYYMMDD-XXXXXXXX in the shop's time zone; timestamp is local", () => {
  const ref = generateReferenceCode(new Date("2026-12-08T23:30:00Z"), "Europe/Budapest");
  assert.match(ref, /^EL-20261209-[0-9A-F]{8}$/, "after midnight in Budapest");
  const ts = formatLocalTimestamp(new Date("2026-12-08T17:30:00Z"), "Europe/Budapest");
  assert.ok(ts.includes("2026") && ts.includes("18:30"), ts);
});

test("resolveCorsOrigin allows listed origins only", () => {
  assert.equal(resolveCorsOrigin("https://shop.example", "https://shop.example, https://www.shop.example"), "https://shop.example");
  assert.equal(resolveCorsOrigin("https://www.shop.example/", "https://shop.example,https://www.shop.example"), "https://www.shop.example");
  assert.equal(resolveCorsOrigin("https://shop.example.evil.com", "https://shop.example"), "");
  assert.equal(resolveCorsOrigin("http://shop.example", "https://shop.example"), "");
  assert.equal(resolveCorsOrigin("", "https://shop.example"), "");
});

test("readConfig reports missing variable names, never values; defaults are sane", () => {
  const empty = readConfig({});
  assert.equal(empty.ok, false);
  assert.ok(empty.missing.includes("ALLOWED_ORIGIN") && empty.missing.includes("RESEND_API_KEY"));
  assert.ok(empty.missing.some((m) => m.startsWith("HMAC_SECRET")));
  const short = readConfig({ HMAC_SECRET: "short" });
  assert.ok(short.missing.some((m) => m.startsWith("HMAC_SECRET")), "short secret rejected");
  assert.equal(empty.storeName, "Webáruház");
  assert.equal(empty.timezone, "Europe/Budapest");
  assert.equal(empty.shopify.apiVersion, DEFAULT_SHOPIFY_API_VERSION);
  assert.equal(readConfig({ SHOPIFY_API_VERSION: "latest" }).shopify.apiVersion, DEFAULT_SHOPIFY_API_VERSION, "invalid version falls back");
  assert.equal(readConfig({ SELLER_PAYS_RETURN: "true" }).sellerPaysReturn, true);
  assert.equal(readConfig({ ADMIN_NOTIFY_EMAIL: "a@b.hu" }).replyTo, "a@b.hu", "reply-to defaults to admin e-mail");
  assert.equal(readConfig({ SHOPIFY_STORE_DOMAIN: "https://x.myshopify.com/" }).shopify.domain, "x.myshopify.com");
});

test("Shopify order-name candidates can never carry search operators", () => {
  assert.deepEqual(shopifyOrderNameCandidates("#1001"), ["#1001", "1001"]);
  assert.deepEqual(shopifyOrderNameCandidates("1001"), ["#1001", "1001"]);
  assert.deepEqual(shopifyOrderNameCandidates("1001 OR email:victim@x.hu"), [], "inputs with operators are not searched at all");
  assert.deepEqual(shopifyOrderNameCandidates("#10.01"), [], "malformed numbers are never rewritten into another order");
  assert.deepEqual(shopifyOrderNameCandidates("##1001"), []);
  assert.deepEqual(shopifyOrderNameCandidates('"*" ( ) :'), []);
  assert.deepEqual(shopifyOrderNameCandidates("FN-1001"), ["FN-1001", "#FN-1001"]);
  const q = shopifyOrderSearchQuery(shopifyOrderNameCandidates("#1001"));
  assert.equal(q, 'name:"#1001" OR name:"1001"');
});

test("customer acknowledgement contains the full declaration, date & time, legal identity; HTML is escaped", () => {
  const data = { customer_name: "<script>alert(1)</script> Anna", customer_email: "anna@example.hu", order_number: "#1001", items_description: "<b>Szék</b>\n2 db", note: "" };
  const mail = buildCustomerEmail(cfg, { referenceCode: "EL-20261208-AABBCCDD", submittedAtLocal: "2026. 12. 08. 18:30:00 CET", data });
  assert.ok(mail.subject.startsWith("Átvételi elismervény"));
  assert.ok(mail.subject.includes("EL-20261208-AABBCCDD"));
  for (const needle of ["EL-20261208-AABBCCDD", "2026. 12. 08. 18:30:00 CET", "anna@example.hu", "#1001", "kijelentem, hogy elállok", "Minta Kft., 1234 Budapest, Minta utca 1.", "1111 Budapest, Raktár utca 2.", "14 napon belül", "https://shop.example/aszf"]) {
    assert.ok(mail.text.includes(needle), `text contains ${needle}`);
  }
  assert.equal(mail.html.includes("<script>"), false);
  assert.ok(mail.html.includes("&lt;script&gt;"));
  assert.ok(mail.html.includes("&lt;b&gt;Szék&lt;/b&gt;<br>2 db"));
  assert.ok(mail.text.includes("a fogyasztót terheli"));
  const sellerPays = buildCustomerEmail({ ...cfg, sellerPaysReturn: true }, { referenceCode: "R", submittedAtLocal: "T", data });
  assert.ok(sellerPays.text.includes("a vállalkozás viseli"));
});

test("admin e-mail: flags manual action only when needed; never a consumer-controlled reply-to", () => {
  const data = { customer_name: "Anna", customer_email: "anna@example.hu", order_number: "#1001", items_description: WHOLE_ORDER_TEXT, note: "" };
  const ok = buildAdminEmail(cfg, { referenceCode: "R1", submittedAtLocal: "T", data, shopifyStatus: "matched:#1001", customerEmailStatus: "sent:re_1" });
  assert.equal(ok.subject.startsWith("[KÉZI TEENDŐ]"), false);
  assert.ok(ok.text.includes("rendelésszám + e-mail egyezik"));
  const deferred = buildAdminEmail(cfg, { referenceCode: "R2", submittedAtLocal: "T", data, shopifyStatus: "unmatched", customerEmailStatus: "deferred:rate_limit", reason: "keret" });
  assert.ok(deferred.subject.startsWith("[KÉZI TEENDŐ]"));
  assert.ok(deferred.text.includes("küldd meg neki kézzel"));
  const retrying = buildAdminEmail(cfg, { referenceCode: "R3", submittedAtLocal: "T", data, shopifyStatus: "disabled", customerEmailStatus: "failed:500:x" });
  assert.equal(retrying.subject.startsWith("[KÉZI TEENDŐ]"), false);
  assert.ok(retrying.text.includes("automatikus újrapróbálás folyamatban"));
  assert.equal(Object.prototype.hasOwnProperty.call(ok, "reply_to"), false);
});

test("businessLabel avoids duplicating identical brand and company names", () => {
  assert.equal(businessLabel({ storeName: "X Kft.", companyName: "X Kft." }), "X Kft.");
  assert.equal(businessLabel({ storeName: "Bolt", companyName: "" }), "Bolt");
  assert.equal(businessLabel({ storeName: "Bolt", companyName: "Bolt Kft." }), "Bolt (Bolt Kft.)");
});

test("sanitising is idempotent: what is confirmed is exactly what is stored", () => {
  const raw = { customer_name: "Anna", customer_email: "a@example.hu", order_number: "#1", items_description: "example.\u0000com és evil.\u0007hu/x", note: "a\u0000b" };
  const once = validatePayload(raw).data;
  assert.deepEqual(validatePayload(once).data, once);
  assert.equal(once.items_description.includes("example.com"), false);
});

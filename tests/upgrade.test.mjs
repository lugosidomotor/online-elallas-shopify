import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";
import { runMaintenance, RETRY } from "../worker/src/core.js";
import { makeD1, makeCtx, makeEnv, installFetchMock, request, validPayload } from "./harness.mjs";

const v0 = readFileSync(new URL("./fixtures/schema-v0.sql", import.meta.url), "utf8");
const upgrade = readFileSync(new URL("../worker/upgrade-from-v0.sql", import.meta.url), "utf8");

test("upgrade-from-v0.sql: existing declarations survive and the 1.0 flow works on the upgraded database", async () => {
  const db = makeD1(v0);
  db.raw
    .prepare(
      `INSERT INTO withdrawals (reference_code, submitted_at_utc, submitted_at_local, customer_name, customer_email, order_number, items_description, note,
         ip_hash, user_agent, customer_email_status, admin_email_status, shopify_sync_status, created_at)
       VALUES ('EL-20261201-ABCDEF', '2026-12-01T10:00:00Z', '2026. 12. 01. 11:00:00 CET', 'Régi Vevő', 'regi@example.hu', '#900', 'Szék', '', 'h', 'UA', 'sent:re_old', 'sent:re_old', 'disabled', 1764583200)`
    )
    .run();
  db.raw.prepare("INSERT INTO used_tokens (token_id, expires_at) VALUES ('t', 1)").run();
  db.raw.exec(upgrade);

  const old = db.raw.prepare("SELECT * FROM withdrawals WHERE reference_code = 'EL-20261201-ABCDEF'").get();
  assert.equal(old.customer_name, "Régi Vevő");
  assert.equal(old.user_agent, "UA", "user agent wipe is opt-in");
  assert.equal(old.customer_email_attempts, 0);
  assert.equal(old.alert_status, "none");
  assert.equal(db.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'used_tokens'").get(), undefined);

  const mock = installFetchMock();
  try {
    const env = makeEnv({ DB: db });
    const ctx = makeCtx();
    const p = await worker.fetch(request("/api/withdrawal/prepare", { body: validPayload }), env, ctx);
    const token = (await p.json()).confirm_token;
    const c1 = await worker.fetch(request("/api/withdrawal/confirm", { body: { confirm_token: token } }), env, ctx);
    const c2 = await worker.fetch(request("/api/withdrawal/confirm", { body: { confirm_token: token } }), env, ctx);
    await ctx.settle();
    const r1 = await c1.json();
    const r2 = await c2.json();
    assert.equal(r1.ok, true);
    assert.equal(r2.reference_code, r1.reference_code, "UNIQUE index on the added token_id column makes confirm idempotent");
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM withdrawals").get().n, 2);
    await runMaintenance(env, Math.floor(Date.now() / 1000) + RETRY.minAgeSeconds + 1);
    assert.equal(db.raw.prepare("SELECT customer_email_status FROM withdrawals WHERE reference_code = 'EL-20261201-ABCDEF'").get().customer_email_status, "sent:re_old", "old rows are not re-sent");
  } finally {
    mock.restore();
  }
});

-- Cloudflare D1 schema – online elállási napló (45/2014. (II. 26.) Korm. rendelet 22. § (1a)–(1c)).
-- Új telepítés:  npx wrangler d1 execute <DB_NAME> --remote --file=schema.sql
-- Meglévő (1.0 előtti) telepítés frissítése: upgrade-from-v0.sql

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_code TEXT NOT NULL UNIQUE,          -- EL-ÉÉÉÉHHNN-XXXXXXXX
  token_id TEXT UNIQUE,                         -- egyszer használatos megerősítő token azonosító (replay-védelem, idempotencia)
  submitted_at_utc TEXT NOT NULL,
  submitted_at_local TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  order_number TEXT NOT NULL,
  items_description TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',             -- kulcsolt hash, 30 nap után törlődik
  customer_email_status TEXT NOT NULL DEFAULT 'pending',   -- pending | sent:<id> | failed:<..> | deferred:<..> | final:<..>
  customer_email_attempts INTEGER NOT NULL DEFAULT 0,
  customer_next_attempt_at INTEGER NOT NULL DEFAULT 0,   -- cron: keret miatt a következő órás ablakig, hiba után fokozódó várakozással
  admin_email_status TEXT NOT NULL DEFAULT 'pending',
  admin_email_attempts INTEGER NOT NULL DEFAULT 0,
  shopify_sync_status TEXT NOT NULL DEFAULT 'disabled',    -- disabled | pending | matched:<név> | unmatched | ambiguous | error:<..>
  shopify_sync_attempts INTEGER NOT NULL DEFAULT 0,
  alert_status TEXT NOT NULL DEFAULT 'none',              -- none | pending | sending:<ts> | sent:<id> | failed:<..> (riasztás a boltnak, ha az elismervény végleg nem ment ki)
  alert_attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_created_at ON withdrawals(created_at);
CREATE INDEX IF NOT EXISTS idx_withdrawals_order_number ON withdrawals(order_number);
CREATE INDEX IF NOT EXISTS idx_withdrawals_customer_status ON withdrawals(customer_email_status, customer_next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_withdrawals_alert_status ON withdrawals(alert_status);

-- Atomi fix ablakos rate limiter (a kulcs tartalmazza az ablak kezdetét)
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  hit_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

-- Cloudflare D1 schema for EU Directive 2023/2673 (Art. 11a) / 45/2014. Korm. rendelet online withdrawal log.
-- Apply with: wrangler d1 execute <DB_NAME> --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_code TEXT NOT NULL UNIQUE,
  submitted_at_utc TEXT NOT NULL,
  submitted_at_local TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  order_number TEXT NOT NULL,
  items_description TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  customer_email_status TEXT NOT NULL DEFAULT 'pending',
  admin_email_status TEXT NOT NULL DEFAULT 'pending',
  shopify_sync_status TEXT NOT NULL DEFAULT 'disabled',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_created_at ON withdrawals(created_at);
CREATE INDEX IF NOT EXISTS idx_withdrawals_order_number ON withdrawals(order_number);

-- Single-use Step 2 confirmation token replay guard
CREATE TABLE IF NOT EXISTS used_tokens (
  token_id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_used_tokens_expires ON used_tokens(expires_at);

-- Atomic SQLite fixed-window rate limiter
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  hit_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

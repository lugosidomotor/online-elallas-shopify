-- Frissítés a nyilvános kiadás előtti (shopify-eu-withdrawal) sémáról az 1.0-ra.
-- Előtte készíts mentést:  npx wrangler d1 export <DB_NAME> --remote --output=backup.sql
-- Futtatás egyszer:        npx wrangler d1 execute <DB_NAME> --remote --file=upgrade-from-v0.sql
-- A tests/upgrade.test.mjs ezt a szkriptet a régi sémán és mintaadaton ellenőrzi.

ALTER TABLE withdrawals ADD COLUMN token_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_token_id ON withdrawals(token_id);
ALTER TABLE withdrawals ADD COLUMN customer_email_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE withdrawals ADD COLUMN customer_next_attempt_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE withdrawals ADD COLUMN admin_email_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE withdrawals ADD COLUMN shopify_sync_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE withdrawals ADD COLUMN alert_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE withdrawals ADD COLUMN alert_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_withdrawals_customer_status ON withdrawals(customer_email_status, customer_next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_withdrawals_alert_status ON withdrawals(alert_status);

-- Átmeneti adatok (nem nyilatkozatok): a replay-védelmet az 1.0-ban a withdrawals.token_id UNIQUE oszlop végzi,
-- a rate-limit kulcsok formátuma pedig megváltozott.
DROP TABLE IF EXISTS used_tokens;
DELETE FROM rate_limits;

-- OPCIONÁLIS adattakarékosság: az 1.0 már nem tárol böngésző-azonosítót (user agent). A régi értékek
-- törléséről az adatkezelő dönt – ha szükséges, vedd ki a megjegyzésből:
-- UPDATE withdrawals SET user_agent = '';

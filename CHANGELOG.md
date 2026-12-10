# Changelog

All notable changes to **online-elallas-shopify** are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), [SemVer](https://semver.org/).

## [1.0.0] - 2026-12-10

First public release, after a full review (own + OpenAI Codex second opinion) of the private pre-release (`shopify-eu-withdrawal`).

### Fixed
- **CORS preflight crashed** (`new Response("{}", { status: 204 })` throws per the Fetch spec), so the storefront could not submit at all. Preflight now returns `204` with a `null` body.
- **Lost declarations:** the replay token was consumed before the declaration was stored; a D1 error or reference collision lost the declaration and retries answered “already confirmed”. Acceptance is now a single atomic `INSERT` with a `UNIQUE token_id`; a failed insert leaves the token usable.
- **Idempotent confirmation:** repeating the same confirmation (lost response, double click, even after the 15-minute token lifetime) returns the stored receipt instead of an error or a duplicate record; repeats consume no quota.
- **Network switches broke step 2:** tokens were bound to the client IP (Wi-Fi ↔ mobile, IPv4 ↔ IPv6). The binding is removed; replay protection comes from the `UNIQUE token_id`.
- **Victim lockout:** per-e-mail limits rejected withdrawals (and replays consumed the quota). Declarations are now always recorded; only the automatic e-mail is held back over quota, staff are alerted (`[KÉZI TEENDŐ]`).
- **Phishing relay:** consumer free text (with links) was mailed from the store’s authenticated domain to arbitrary addresses. URLs, bare and internationalised host names (any IANA TLD incl. Unicode TLDs via IDNA, generated list in `worker/src/tlds.js`, `scripts/update-tlds.mjs`) and e-mail addresses are stripped from free text before confirmation (names typed without a space such as “Dr.Kiss” are preserved); per-recipient and global hourly e-mail caps.
- **Shopify search injection / wrong order:** order numbers were interpolated into Shopify’s search language and any returned order with the same e-mail could be tagged. Only inputs that already are a valid order name (`#` + `[A-Za-z0-9_-]`) are searched — malformed input is never rewritten into another order number — and the returned name and e-mail must match exactly; GraphQL `errors` are no longer reported as success; tags are added atomically with `tagsAdd`; a failed note write (`partial:`) is retried; API version configurable (default `2026-04` instead of unsupported `2025-01`).
- **Mandatory item list** removed: only name, contract identifier and e-mail are required (22. § (1a)); empty means “Teljes rendelés”.
- **Turnstile tokens were burned** by validation errors; validation now runs first and the widget is reset after every attempt.
- **Rate-limit race:** single atomic `INSERT … ON CONFLICT … RETURNING`, window start in the key.
- **Unbounded body reads:** streamed byte cap (413) regardless of `Content-Length`.
- **Unhandled exceptions** returned bare 500s without CORS headers; now JSON with CORS.
- Reference codes: 32 random bits (was 24) with collision retry.

### Added
- **Durable e-mail outbox semantics:** status + attempt counters per declaration; the cron (every 10 minutes, max. 40 external calls per run) retries failed acknowledgements, sends quota-deferred ones as soon as the quota allows (blocked rows are parked until the next quota window via `customer_next_attempt_at`, failed ones back off exponentially from 5 minutes to 6 hours, so no address can starve the others; budget checked before quota), and on final failure hands over to a separately retried staff alert (`alert_status`, claimed with a timestamp so a crashed run — even on the last attempt — is recovered or finalised and logged). Resend idempotency keys are bound to the exact payload (delivery is at-least-once, documented). Exhausted Shopify and admin work are finalised independently and visibly; cron query and write failures propagate to Cloudflare.
- Background work (Shopify sync, staff notification) runs under `waitUntil`, so a closed tab cannot cancel it; the cron finishes anything left pending.
- **Átvételi elismervény** e-mail per 22. § (1c): full declaration content (incl. e-mail address), day and time of sending (receipt), legal identity, return address, return-cost and refund information. Token limit sized for the largest valid multibyte declaration.
- `GET /health` with configuration check (variable names only), fail-closed `503` when required config is missing.
- Data minimisation: IP hashes cleared after 30 days, user agent no longer stored, optional `RETENTION_DAYS` purge.
- Theme: always-visible **“Elállás a szerződéstől”** link section for the header/footer groups (22. § (1b)); accessible form (field-linked errors, focus management, live region), no-JS fallback without leaking data into URLs, idempotent retry UI, printable receipt.
- Tests: 57 `node:test` cases including end-to-end Worker flows on a SQLite-backed D1 emulation and the upgrade path; verified in `wrangler dev` (workerd, local D1, concurrent confirmations); CI with Node 22/24, Wrangler dry-run bundle and Shopify Theme Check.
- `upgrade-from-v0.sql` for existing pre-release deployments (non-destructive for declarations; user-agent wipe is opt-in).

### Changed
- Store-specific values moved out of the repository (`wrangler.example.toml`; `wrangler.toml` is git-ignored).
- The admin notification no longer uses the consumer’s address as `Reply-To`.

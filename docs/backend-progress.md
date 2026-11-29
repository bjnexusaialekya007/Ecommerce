# Backend progress

## Assumptions (W1)
1. The frontend contract (`src/api/client.ts`) is a TypeScript interface, not an HTTP route table. Route paths and verbs are decided phase by phase and written into `docs/api-contract.md` BEFORE the route is implemented (W3 onward). W1 defines only `/api/health` and `/api/config/public`.
2. Error envelope is `{ error: { code, message, field?, requestId } }` using the frontend `ErrorCode` set. HTTP status per code is in `worker/lib/errors.ts` (`STATUS_BY_CODE`). The frontend must read `error.code`, not the status.
3. `/api/config/public` serves the default client config minus `adminAllowlist`. The per-customer values later come from `wrangler.jsonc` vars and secrets (spec rule 7).
4. W1 tests use Hono's `app.request()` under Node, not `@cloudflare/vitest-pool-workers` (vitest 5 compatibility not yet checked). `wrangler dev` was also run against real workerd by hand.
5. No new frontend file changed. `package.json` gained `hono` and `wrangler` (exact pins) and the scripts `dev:worker`, `deploy:staging`; `test` now runs `src` and `worker`.

## W1 results (real output, 2026-11-28)
- `npm run typecheck`: exit 0.
- `npm test`: 7 files, 50 tests passed.
- `wrangler deploy --dry-run`: bundles; bindings listed: ASSETS, ENVIRONMENT.
- `wrangler dev --local`: `GET /api/health` 200 with `x-request-id`; `GET /api/config/public` 200 (no admin allowlist); `GET /` 200 (SPA via assets); cross-site `POST /api/x` 403 `FORBIDDEN` envelope.

## Not done yet
W2 database, W3 catalog and quote, W4 auth, W5 orders and payments, W6 admin, W7 SEO at the edge, W8 notifications and cron, W9 cutover.

## F0 results (real output, 2026-11-28)
Branch `phase/f0-hygiene` (built on `backend/w1-scaffold`, so merging it also merges W1).
- `bun.lock` deleted, `engines.node >= 22` added. `rm -rf node_modules && npm ci` works.
- Bundle: the old budget only measured `index-*.js` (190.3 KB). Splitting code made that number misleading, so `scripts/check-budget.ts` now measures all JS loaded up front (entry plus modulepreload links in `dist/index.html`) against the same 170 KB limit. Result: **169.6 KB across 54 files (limit 170 KB)**. This is a thin margin; Cloudflare serves Brotli, which is smaller. Changes: mock API loaded on first call (`src/api/index.ts`), motion features lazy, runtime zod validation and the demo config moved out of first load (`src/config/validate.ts`; used by `?client=demo`, `?invalidConfig=1` and dev).
- Bug found and fixed from screenshots: home hero buttons showed the raw keys `hero.primaryCta` / `hero.secondaryCta`; added `hero.*` keys to `src/i18n/en.ts`, pointed the two section headings at the existing `home.categoriesHeading` / `home.bestSellersHeading` keys, and added `src/i18n/keys.test.ts` so a missing key fails CI.
- `npm run typecheck` exit 0; `npm test` 8 files, 51 tests passed; `build:seo` 19 routes; `check:budget` passes.
- Browser run (Playwright, preview build, 3 widths): no console or page errors except blocked Google Fonts (sandbox has no internet); add-to-cart then cart shows the item through the lazy API.
- Screenshots: `docs/screens/*.png` (6 screens x 3 widths).

### UI review (J6), only what was actually looked at
Looked at: home 375, product 375, cart 375, admin login 1280. Not yet reviewed by eye: shop, checkout with items, order status, admin orders and products after login, tablet widths. NOT RUN: real-device Lighthouse, usability test.
Findings: (1) raw i18n keys on home: fixed. (2) Admin login says "Staff Operations Sign In / any team admin email" but only the two allowlisted owner emails can sign in: reword (owner decision). (3) The "Closed now" banner and the "Closed now" chip both show on home while the shop is closed: harmless, consider keeping one. (4) Fonts could not load in the sandbox, so typography was not judged.

## W2 results (real output, 2026-11-28)
Branch `phase/w2-database`. Added: `worker/db/{schema,classification,seed}.ts`, `drizzle.config.ts`, `migrations/0000_init.sql`, `scripts/seed-local.ts`, D1 binding `DB` in `wrangler.jsonc` (staging and production have placeholder ids `REPLACE_WITH_*`; create the real databases with `wrangler d1 create` before deploying), `docs/data-model.md` and the route table in `docs/api-contract.md`.
- 25 tables, 18 `CHECK` constraints (money >= 0, enums, weights, GST rate in 0/5/12/18/28), unique and FK constraints, indexes for every admin filter and for the reservation expiry scan.
- `npm run db:migrate:local` on a fresh local D1: 61 commands, `0000_init.sql` OK.
- `npm run db:seed:local`: 53 statements; counts: 4 categories, 5 products, 12 SKUs, 4 price tiers, 2 coupons, 2 zones, 9 zone pincodes, 10 shipping rates.
- `npm run typecheck` exit 0; `npm test`: 9 files, 62 tests passed (11 new, run against a real local D1 through wrangler's `getPlatformProxy`): seed loaded, every catalog column classified, public selectors exclude wholesale and admin-only fields, negative paise rejected, unique sku_code and slug, FK restrict, duplicate webhook event id rejected, unique idempotency key / public code / invoice number, invalid status rejected, reservation expiry index exists, `db.batch` rolls back on failure.
- Dependencies added: `drizzle-orm 0.45.2`, `drizzle-kit 0.31.10` (dev), `@cloudflare/workers-types 5.20261127.1` (dev; this is the exact peer range wrangler 4.169.0 requires, and it is under 14 days old, so it breaks the pin-age rule on purpose).
- Repo hygiene: `.wrangler/state/` (local database files, 21 of them) had been committed by mistake; removed from git and `.wrangler/` added to `.gitignore`.
Assumptions: the real entity fields (from `src/shared/schemas.ts` and `OrderRecord`) were used, not the earlier draft list; `status` of products and SKUs is classified admin-only for the public selector but the storefront filters on `active` server-side; product/SKU status enums are validated in the app layer (zod), only order-side enums have DB CHECKs.
NOT RUN: migration against a remote (staging) D1, because no Cloudflare account is connected yet.

## W3 results (real output, 2026-11-29)
Branch `phase/w3-catalog-quote`. Read side only: `GET /api/catalog`, `GET /api/products/:slug` (with `redirectedFrom` for old slugs), `GET /api/shop-status`, `GET /api/serviceability?pincode=`, `POST /api/cart/quote`. Files: `worker/db/index.ts`, `worker/services/{catalog,config}.ts`, `worker/context.ts`, `worker/routes/catalog.ts`, `worker/test/d1.ts`, `worker/w3.test.ts`.
- The quote endpoint loads products/SKUs/tiers/coupons from D1 and calls the same `computeQuote` the storefront uses; the client never sends prices.
- `npm run typecheck` exit 0; `npm test`: 10 files, 89 tests passed (27 new, real local D1).
- Tests: 14 quote requests from the D1-backed endpoint equal the shared engine on the seed data to the paisa (pickup, IGST courier, local zone, free-shipping threshold, percent and fixed coupons, invalid coupon, stock, sold-out, max per order, unknown SKU, out-of-zone local, closed on weekly off); the shared quote self-test cases pass; client-sent prices are ignored; serialized-response grep finds no wholesale price/MOQ, tier ids, coupon codes, admin allowlist; draft/archived products and SKUs are hidden; D1 shop switch overrides hours and returns SHOP_CLOSED; zones edited in D1 apply without redeploy.
Assumptions: shop switch values in `settings.shop_switch` are `config|auto|open|closed`; zones and rates in D1 override static config.
Contract gap: the public catalog returns no coupons, so the admin screens need a coupons endpoint (planned in W6).
NOT RUN: remote D1 / deployed Worker; wholesale-approved quotes (need sessions, W4).

## W4 results (real output, 2026-11-29)
Branch `phase/w4-auth`. Added: `POST /api/auth/otp`, `/auth/verify`, `/auth/logout`, `POST /api/wholesale/register`, `GET /api/wholesale/me`; session middleware (`loadSession`, `requireOwner`, `requireBuyer` for W5/W6); `worker/services/{auth,rateLimit,turnstile,mail}.ts`, `worker/lib/crypto.ts`.
- `npm run typecheck` exit 0; `npm test`: 11 files, 109 tests passed (20 new, real local D1).
- OTP: 6 digits (unbiased), HMAC-hashed with a server pepper, 10 min expiry, max 5 attempts, single use (atomic consume), a new code invalidates the old one. Unknown or non-allowlisted emails get the same 200 and no email (no enumeration).
- Sessions: 256-bit random id in an HttpOnly, SameSite=Lax cookie (`Secure` outside local); only its HMAC is stored. Separate cookies `sid_owner` / `sid_buyer`. Owner 12 h, buyer 14 days. Logout revokes server-side. Owner allowlist re-checked on every request. Wholesale approval is read live from D1, so approve/reject applies on the next request.
- Rate limits (D1, atomic upsert): OTP request 3 per 15 min per email, 10 per hour per IP; verify 10 per 15 min per email, 30 per 15 min per IP; wholesale register 5 per hour per IP.
- Turnstile verify service fails closed (missing secret outside local, network error, `success` not true). Resend sender fails hard when unconfigured outside local. Both are covered with fake fetch; Turnstile is wired into order creation in W5.
- Fails closed: outside local without `SESSION_PEPPER` auth returns 500; the OTP code is returned (`devOtpHint`) only in local.
Contract differences to handle in W9: (1) `registerWholesale` no longer signs the buyer in; the UI must send them to the OTP step. (2) `requestOtp` returns `ok` for unknown emails; the mock's "email not found" error is gone on purpose. (3) Bad OTP is `UNAUTHENTICATED` (401), field `otp`. (4) `getWholesaleMe` orders/quotes are empty until W5/W6.
Secrets needed before deploy: `SESSION_PEPPER` (32+ random chars), `TURNSTILE_SECRET`, `RESEND_API_KEY`, `MAIL_FROM`.
NOT RUN: real Resend delivery, real Turnstile, remote D1.

## W5 results (real output, 2026-11-29)
Branch `phase/w5-orders`. Added: `POST /api/orders` (header `Idempotency-Key`), `GET /api/orders/:code?last4=`, `GET /api/orders/:code/invoice?t=`, `POST /api/payments/razorpay/order`, `POST /api/payments/razorpay/verify`, `POST /api/webhooks/razorpay`. Files: `worker/services/{orders,razorpay,quote}.ts`, `worker/routes/orders.ts`; catalog and quote now subtract live stock holds.
- `npm run typecheck` exit 0; `npm test`: 12 files, 141 tests passed (32 new, real local D1).
- Stock: online orders hold stock for 15 minutes (a `reservations` row per line, inserted only if `stock - active holds >= qty`); paid orders take stock when payment is confirmed; COD takes stock at once. Shoppers and quotes see stock minus holds. Burst tests: 7 simultaneous buyers for 4 packs give exactly 4 orders (online and COD).
- Payment confirmation is one gated D1 batch shared by the checkout callback and the webhook: the first call inserts the payment row and everything else (status, invoice number, stock, hold release) runs only if that row exists. A burst of 5 mixed verify/webhook calls pays once (checked by removing a guard: the test fails). Invoice numbers are gap-free per financial year (`BHN/26-27/00001`), allocated in the same batch.
- Webhook: HMAC of the raw body, event id stored first (repeat deliveries acknowledged; an unfinished earlier delivery is processed again), `payment.captured` / `order.paid` / `payment.failed` handled, unknown events and unknown orders acknowledged with 200. Amount different from the order total: not accepted, order flagged `amount_mismatch`. A second payment on a paid order, or money on a cancelled order, is stored as `captured_unmatched` and flags the order. A payment after expiry still pays the order (stock clamped at 0, coupon counted again, note recorded).
- Idempotency: same key returns the same order (also when two requests arrive together). Rate limits: orders 10/h per IP and 5/h per phone; order lookup 20 per 15 min per IP and 10 per 15 min per code; invoice link and Razorpay endpoints limited per IP.
- Totals, tax and prices come from the server quote only; wholesale prices apply only to an approved session (tested).
- If Razorpay cannot create the provider order, the order, hold and coupon use are rolled back (tested).
- `expireDueOrders` releases holds and coupon uses after 15 minutes; it is called by the cron in W8 (until then, time alone frees held stock, tested).
Contract notes for W9: `createRazorpayOrder` also returns `keyId`; `getOrder` and the invoice link return the full record (needs the phone's last 4 digits or the invoice token); `emailLog` is empty until W8.
Needs from you before real payments: Razorpay test `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (and the webhook URL `/api/webhooks/razorpay` set in the Razorpay dashboard for `payment.captured`, `payment.failed`, `order.paid`).
NOT RUN: real Razorpay (test mode), real Turnstile, remote D1, emails on order (W8).
Known limit: stock is clamped at 0 on a late payment, so a late payer can be oversold by design (the order is paid and recorded; the owner resolves it in W6).

## W6 results (real output, 2026-11-29)
Branch `phase/w6-admin`. Everything under `/api/admin/*` needs an owner session (anonymous, garbage cookie, buyer cookie and an approved wholesale buyer all get 401 on every admin route: tested route by route); responses are `no-store`.
- `npm run typecheck` exit 0; `npm test`: 13 files, 168 tests passed (27 new, real local D1).
- Orders: list (filter, newest first, 3 queries), detail, `transition`, `ship`, `resolve-mismatch`. Status changes follow the shared state machine; setting `paid`/`expired` by hand is refused. Each change is one batch gated on an audit row, so two owners acting at once cannot both apply it (tested; removing the guard makes the test fail). Cancel/refund of a paid, unshipped order puts packs back and returns the coupon use; cancel of an unpaid order releases the hold; refund after shipping does not restock. Courier tracking links must be https or come from the courier template.
- Catalog: `GET /admin/catalog` (drafts, archived, wholesale prices, tiers). `POST /admin/products` (new products start as drafts; slug change keeps the old address as a redirect; slug uniqueness incl. history) and `POST /admin/skus` (price changes go to the price log; retail <= MRP; wholesale <= retail; SKU code locked once ordered; tiers replaced as a set). CSV: dry-run lists bad rows, commit is one batch (all or none), max 200 rows, re-import updates prices with a price log.
- People: buyers list/approve/reject (approval takes effect on the buyer's next request; no GSTIN, no approval); public `POST /wholesale/quotes` (server fills names/codes, rate limited) and admin quotes list/update.
- Settings: coupons (usedCount can never be set by the client), zones (a pincode in two zones is refused; applies to serviceability at once), shipping slabs (overlaps refused; changes the courier fee in quotes), settings (only `maintenance`, `dispatchDays`, WhatsApp number are editable; anything else is ignored), shop switch (`open|busy|closed|auto`), reports (paid-and-after orders only, IST days), audit + price log, JSON export (no sessions/OTP/rate-limit tables).
- `/api/config/public` now shows the owner-edited values from D1.
Contract notes for W9: new owner-only reads `GET /admin/catalog`, `/admin/coupons`, `/admin/config` (the screens need them); `adminUpsertProduct` creates drafts; `adminExportAll` returns a file body; `adminRetryEmail` moves to W8.
Not done in W6 (decided): refunds do not call Razorpay (the owner refunds in the Razorpay dashboard and then marks the order refunded); buyer approved/rejected and order emails come in W8; image upload to R2 is not built (products take an https or /path image URL).
NOT RUN: remote D1, real Razorpay refund.

## W7 result: SEO at the edge
- The Worker now owns page routes. Each GET/HEAD path without a file extension returns the SPA shell with that page's real title, description, canonical, robots, Open Graph/Twitter tags, JSON-LD (WebSite, Store, Product, BreadcrumbList) and a `<noscript>` facts block, built from D1 at request time. Catalog edits are live on the next request, no redeploy.
- Head injection is string-based (not HTMLRewriter) so it is testable in Node; shell tags are stripped first so each appears once; JSON-LD is escaped so owner text cannot break out of the script tag.
- Status codes: 301 for a renamed product slug, trailing slash and uppercase; 404 + `noindex` for unknown/draft/archived products, unknown categories and unknown paths; private pages (cart, checkout, track, account, admin, order, invoice, wholesale login/register/quote) are 200 + `X-Robots-Tag: noindex`; filtered `/shop?...` is `noindex, follow`.
- `/sitemap.xml`, `/robots.txt` (follows `seo.aiBots`), `/llms.txt` (404 when `features.llmsTxt` is off) are live from D1. Static pages carry no invented `lastmod`.
- Only public catalog data is read, so wholesale prices cannot reach any SEO output (tested with and without an approved wholesale cookie).
- `wrangler.jsonc` `run_worker_first` now sends everything except hashed assets and static files to the Worker, which keeps asset requests off the Worker invocation quota.
- Tests: `worker/w7.test.ts` 15 tests; full suite 183 passing across 14 files; typecheck clean; `npm run build` OK.
- NOT RUN: real `wrangler dev` against `dist`, remote D1/Cloudflare, Google Rich Results check. Prerendered static HTML is no longer used for serving.

## W8 result: emails, email log, retry, cron
- `worker/services/notify.ts`: plain-text mails built from the order as it is now. Customer: placed (COD), payment received (with invoice link), dispatched (courier, tracking), delivered, cancelled, refund issued. Owner: new-order alert on COD placed and on payment. Buyer: wholesale approved / rejected (with reason).
- Sent only by the code path that won the change (payment gate, status gate, idempotent create), so repeat webhooks, double clicks and replays send nothing more. An 8-call simultaneous verify/webhook burst sends one customer mail and one owner alert (mutation-checked: removing the winner check fails that test).
- A mail failure never blocks payment or a status change. Every attempt is written to `email_log` (who, event, subject, outcome, attempt, error; bodies are not stored). `orders.email_failed_flag` is true while some mail has failed and not been sent since.
- Owner sees the log in `emailLog` on admin order reads. Public order responses (create, track, verify, invoice) always return an empty `emailLog` and flag.
- `POST /admin/orders/:id/retry-email` resends failed mails rebuilt from the current order (attempt + 1); 400 if there is nothing to resend.
- Cron every 5 minutes (all three wrangler environments): `runScheduled` expires unpaid orders past their hold and frees stock, then retries failed mail, at most 3 attempts in total per mail, 10 per run. The owner can still resend by hand after that.
- Decided: invoices stay as the existing token-protected JSON + SPA invoice page (no server-rendered PDF); no WhatsApp/SMS.
- Tests: `worker/w8.test.ts` 9 tests; full suite 192 passing over 15 files; typecheck clean; build OK. W5/W6 test cleanup now also clears `email_log`.
- NOT RUN: real Resend send, a real cron trigger on Cloudflare, remote D1. Mail needs `RESEND_API_KEY` and `MAIL_FROM` (domain verified in Resend) before it sends outside local.

# ZKR Ecommerce — Payment Reconciliation Decision Register

**Date:** 2026-12-15  
**Revision:** 2 — synchronized with the five mandatory architecture corrections  
**Baseline:** `master` @ `071d190`  
**Companion:** `ZKR_PAYMENT_RECONCILIATION_ARCHITECTURE.md` (Revision 2)  
**Status:** Proposed — no decision here is implemented and no schema/API/DB change was made.

This register separates decisions the engineering team can make on technical grounds from decisions that require the business owner's approval. Each entry gives the recommended default, alternatives, and consequences. Where an alternative has a cost or risk, it is stated explicitly.

---

## 1. Technical decisions (engineering-owned)

### T1. Persist a PaymentAttempt (checkout session mapping) before calling Stripe

- **Recommended default:** Yes. Create `PaymentAttempt` and `InventoryReservation` rows in the same DB transaction as the order and stock decrement. Store Stripe Session ID and URL after creation. Use a server-derived immutable Stripe idempotency key (`attempt.id`) as a short-term provider safeguard. **`PaymentAttempt` rows and unique constraints are the authoritative long-term duplicate-prevention mechanism; Stripe retains idempotency results for at least 24h and may prune keys afterward.**
- **Alternatives:**
  - Store only Session ID on `Order` after Stripe call. Cheaper schema, but no `CREATING` state, no idempotency key storage, no way to recover a crash before response.
  - Call Stripe first, then write order. Avoids orphan DB attempts but creates payment sessions without a reserved order and makes price/stock integrity harder.
- **Consequences of default:** one extra table and state machine; reliable recovery and application-level duplicate prevention. No duplicate Stripe sessions during provider retention; after retention, reconciliation must inspect existing state before any new Session (see T18). Requires cleanup/retention for abandoned attempts.

### T2. Client Idempotency-Key + DB uniqueness

- **Recommended default:** Checkout page generates a UUID per cart-submit intent, keeps it across retries, sends it in `Idempotency-Key`; server scopes lookup to `(userId, key)` unique. Client generates a new key only when starting a genuinely new checkout after a terminal failure or cart change.
- **Alternatives:**
  - No client key; rely on one-open-attempt-per-user or hash of cart. Less client work but cannot distinguish intentional new checkout from retry.
  - Server-only key from session + cart. Reuse may suppress valid second purchase of the same cart.
- **Consequences:** prevents double orders/stock reservations for the same click/retry; requires client state handling (key persistence, handling 409/retry states). An attacker cannot read another user's attempt because lookup is scoped by user.

### T3. Explicit Stripe timeout and retry settings

- **Recommended default:** Configure Stripe client with timeout ~10–15 seconds and `maxNetworkRetries: 2` only while the `PaymentAttempt` is inside Stripe's ≥24-hour idempotency retention window and uses the same deterministic key/parameters. Do not auto-retry non-idempotent calls without an idempotency key. After retention, reconcile existing session/payment state first; never retry create merely because the key may have expired. In workers use bounded exponential backoff with jitter.
- **Alternatives:** Keep SDK defaults (80-second timeout, 1 retry) or no retries. Defaults risk long request holds and ambiguous outcomes; no retries increases stale attempts.
- **Consequences:** faster failure detection; safe retries within provider retention; must gate automatic retries on retention and stable parameters; need route max-duration alignment.

### T4. Durable webhook inbox with unique provider event ID

- **Recommended default:** Add `WebhookEvent` with unique `(provider, eventId)`, verified payload persistence, statuses `RECEIVED → PROCESSING → PROCESSED | FAILED → DEAD_LETTER`, plus `NEEDS_REVIEW` for verification mismatches, lease-based atomic claim and retry schedule. Verify signature before any write. Add the transactional email outbox in the same M3 milestone (see T10).
- **Alternatives:**
  - Current state-guard-only approach: no new table, but no replay/audit/retry state, no crash recovery for email, no dead-letter visibility.
  - Queue service (QStash/SQS) as inbox: extra infrastructure and delivery auth; still needs DB state/idempotency.
- **Consequences:** cross-instance/restart-safe idempotency and replay; operationally visible failures; payload storage needs PII/retention controls. Worker must process DB-only transactions; payment + outbox INSERT + transition audit commit atomically.

### T5. Use PostgreSQL locks, not Redis or in-memory locks, for payment/inventory concurrency

- **Recommended default:** Per-order row lock (`SELECT ... FOR UPDATE`) or `pg_advisory_xact_lock(hashtext(orderId))` plus conditional `updateMany` guards in every transition transaction. Job-level advisory lock for reconciliation overlap. Keep transactions free of Stripe network calls.
- **Alternatives:** Redis distributed locks (ioredis exists but `REDIS_URL` is absent; another outage domain); rely only on conditional updates (single-row safe but multi-row order+reservation invariants less explicit); serializable isolation everywhere (retry complexity).
- **Consequences:** no new infrastructure; consistent across instances; small lock contention per order only; must consistently acquire locks in the same order and avoid long transactions.

### T6. InventoryReservation per order item required; separate InventoryMovement ledger optional

- **Recommended default:** Add `InventoryReservation` with states `RESERVED → CONSUMED | RELEASED` (and optional approved `RESTOCKED`). Stock increments only when a conditional reservation transition succeeds in the same transaction. Add DB `CHECK (stock >= 0)` after precheck.
- **Alternatives:**
  - Keep scalar stock + order-state guards only: less schema, but cannot represent paid-then-restocked per line or audit partial returns; restore logic remains coupled to order status.
  - Full append-only movement ledger first: better accounting audit, more write/query plumbing and reconciliation work; not needed to fix correctness now.
- **Consequences:** reliable once-only stock restore and clear reservation lifecycle; slight write overhead and backfill for existing orders. Movement ledger can be added later without changing reservation states.

### T7. Scheduler and worker mechanism (Neon Function Trigger is proposed, not deployed)

- **Recommended default:** Implement reconciliation as a host-agnostic, database-leased TS module; propose scheduling it with a **Neon Function Trigger** (every ~5 minutes for stale-attempt/session/webhook/outbox work; hourly audit). The Neon project region is **AWS US East 1**; official Neon documentation indicates Function Triggers are supported there, but **actual project-level availability, plan eligibility and permissions are unverified, and no trigger, function or job has been deployed**. Use DB advisory lock + `ReconciliationRun` heartbeat.
- **Durability boundary:** Neon Functions are execution infrastructure, **not a durable job queue**. Application tables (`PaymentAttempt`, `WebhookEvent`, `OutboxMessage`, `ReconciliationRun`), row leases, retry schedules and idempotent workers provide durability. Do not assume the trigger delivers exactly once or always fires; missed-run heartbeat alerts are required.
- **Fallback:** expose the same module through a secret-protected application endpoint invoked by an external scheduler. Vercel Cron is conditional only if Vercel hosting is confirmed (not assumed).
- **Alternatives and consequences:**
  - **Vercel Cron:** low effort only if Next.js is confirmed on Vercel; repository has no `vercel.json` or deployment proof. Do not assume.
  - **External cron → protected route:** host-agnostic, cheap, adds a scheduler dependency and public endpoint needing secret/IP controls; the documented fallback.
  - **Dedicated worker:** strong loop/control but adds hosting, supervision, deployment and cost; overkill for current volume.
  - **Queue-based:** good at high scale but adds a service and duplicate/retry semantics; unnecessary at current scale; revisit if volume grows.
- **Consequences:** Neon Function Trigger requires setup/deploy verification (`neon.ts`, dependency), permission confirmation and deployment testing before claiming support; until then it is only a candidate. Core job must never release stock on Stripe retrieval errors — only on confirmed unpaid/expired state.

### T8. Separate payment, fulfillment, inventory-reservation and refund states

- **Recommended default:** `PaymentStatus`: PENDING, PAID, PARTIALLY_REFUNDED, REFUNDED, FAILED. Keep `Order.status` as fulfillment timeline (PENDING, CONFIRMED, PROCESSING, SHIPPED, DELIVERED, CANCELLED, plus review/hold state); add `RefundStatus` per refund; explicit reservation states. Admin fulfillment changes go through a validated fulfillment service; financial/payment changes go through dedicated payment/refund services. Admin authorization alone is not sufficient protection (see T16).
- **Alternatives:** keep current overloaded `OrderStatus` with REFUNDED/FAILED/PAID-like values; minimal migration, but cannot represent shipped+partially refunded and invites admin invariants bypass.
- **Consequences:** clearer UI/reporting and safer transitions; requires mapping old enum values and updating queries/UI that filter `status = REFUNDED` or `paymentStatus = PAID`. Remove old enum values only in a later migration after backfill.

### T9. Refund records and amount accounting

- **Recommended default:** `Refund` table with unique `stripeRefundId`, `amountMinor` integer, currency, status, order/payment links; `Order.amountRefundedMinor` recomputed from successful refund rows; `PaymentStatus.PARTIALLY_REFUNDED` when `0 < refunded < total`, `REFUNDED` when `>= total`. Record refund events from verified webhooks (not just admin API response).
- **Alternatives:** keep only `Order.paymentStatus = REFUNDED` on full refund (current); no partial history, no audit, no failure/retry state. Or use Decimal columns per project style; workable but conversion/rounding must be explicit.
- **Consequences:** partial/full accuracy and auditability; more rows and recomputation; need handle refund IDs missing from older event shapes and avoid double counting duplicate events.

### T10. Transactional email outbox in Milestone 3 (not deferred to M7)

- **Recommended default:** Insert one `OutboxMessage` row in the **same database transaction** as the verified `PAID/CONFIRMED` transition (and `OrderTransition` audit). Unique `dedupeKey` (`order-confirmed:<orderId>`) and unique `(orderId, type)` prevent duplicate rows. Email delivery runs asynchronously outside the payment transaction: a worker claims the row with a lease, sends through Resend with timeout, passes the stable `dedupeKey` as provider idempotency key where supported, marks `SENT`, or retries with bounded exponential backoff + jitter and dead-letters with alert. Missing `RESEND_API_KEY` or Resend failures never roll back or corrupt payment confirmation.
- **Alternatives:** keep inline email with `.catch()` (current): can lose email forever if crash or provider failure after order update, or Stripe retry resend logic (fragile, duplicates possible); defer outbox to M7 (rejected — M3 already handles the paid webhook and must make email intent atomic with payment).
- **Consequences:** payment commits even when email provider is down; email intent is never lost after a committed PAID; one small table/worker and retention/PII controls; logical at-most-once via unique dedupe key + single active lease; crash after provider accepts but before `SENT` commit may rely on provider idempotency key within its retention, not guaranteed forever. Mandatory M3 scope, not optional.

### T11. Webhook processing model and HTTP response semantics

- **Recommended default:** Verify raw-body signature → insert inbox unique → claim with lease → run strict payment verification (T15) → process synchronously with short DB transactions → return `200` when processed, durably accepted, or persisted as `NEEDS_REVIEW`. On transient processing failure, mark FAILED with backoff and return `500` while retryable so Stripe retries; after dead-letter return `200` to avoid endless Stripe retries and alert operator for replay. Check `livemode` matches expected mode; any verification mismatch never confirms, marks review with diagnostics, makes no stock change.
- **Alternatives:** always return `200` immediately after inbox insert and process only via worker (lower latency but delayed confirmation/email if worker stalled); always return `200` even on DB failure (unsafe; event lost unless Stripe doesn't retry — never do this).
- **Consequences:** durable acceptance and retries; need clear dead-letter/review alert/runbook; avoid sending secrets/PII in error logs.

### T12. Checkout rate limits and abuse controls

- **Recommended default:** Per-user (and optionally per-IP) limit on `/api/checkout` using existing rate limiter pattern (Redis when configured, process-local otherwise as defense-in-depth); cap open PENDING attempts/orders per user; no arbitrary client-supplied price/quantity beyond validated ranges.
- **Alternatives:** leave open (stock reservation abuse/hoarding); or WAF-only (not present). 
- **Consequences:** protects stock from reservation DoS; users hitting limits need clear 429 UX; multi-instance production should configure Redis for shared limits, though DB constraints still protect correctness.

### T13. Raw webhook payload retention and storage minimization

- **Recommended default:** Store the verified event payload needed for replay (or a minimized payload containing required fields/IDs) with strict DB access; purge raw payloads after a defined window (e.g., 30–90 days) while keeping sanitized event metadata longer. Never log payloads or PII.
- **Alternatives:** store full payloads indefinitely (privacy/compliance exposure); store only event metadata (smaller, but replay may require re-fetching from Stripe).
- **Consequences:** replay-safe retries and audit; must implement cleanup job and privacy policy alignment. Business/legal owner should confirm retention period.

### T14. Segment legacy code paths

- **Recommended default:** Close the exported legacy `createOrder` server action and generic admin status writes in M4 (see T16, T17); keep compatibility fallbacks during migration only for existing webhook metadata (`orderNumber`) and `Order.paymentId` dual-read/write until old rows close.
- **Alternatives:** leave legacy paths active; lower short-term work, but alternate code can bypass reservations/refunds/verification and admin audit.
- **Consequences:** fewer inconsistent entry points; small compatibility shims; no production order creation outside the validated service.

### T15. Strict payment verification before any PAID/CONFIRMED transition

- **Recommended default:** One shared verification service used by webhook and reconciliation. Require: valid raw-body webhook signature; matching configured Stripe test/live mode (`event.livemode` + retrieved Session/PaymentIntent `livemode`); Session/PaymentIntent association with the intended `Order` and `PaymentAttempt` (metadata `orderId`/`orderNumber`/`attemptId`, `client_reference_id`, stored IDs, uniqueness); authoritative Stripe `payment_status='paid'`, Session complete, PaymentIntent `succeeded`; exact expected amount in integer minor units; exact expected currency; safe local order/reservation state. Only then atomically set `PAID/CONFIRMED`, consume reservation, insert `OutboxMessage` and `OrderTransition`. Any mismatch/missing association/wrong amount/currency/mode must never confirm: mark known order/attempt `needsReview` + `NEEDS_REVIEW` event, persist diagnostics (expected/actual values, IDs, reason code, safe payload), make no stock changes, alert operator; return `200` for persisted mismatches to stop retries and `500` for transient failures.
- **Alternatives:** keep current `payment_status=paid` + metadata order number check (fast but unsafe: wrong amount/currency/mode/association can confirm); verify amount only in UI or success page (UI is not proof and can be forged/stale); skip Stripe retrieve and trust only event object (still need exact checks; retrieval reduces ambiguity for Session/PI state, though signed event fields can be verified too). Recommended default uses signed event plus authoritative Session/PI retrieval before commit.
- **Consequences:** prevents wrong-amount/wrong-mode/mis-associated confirmations and unsafe stock changes; adds Stripe read latency in webhook/worker (bounded timeout/retry, not inside DB locks); mismatch handling needs operator review queue and diagnostics/retention; test-mode E2E must cover each mismatch case.

### T16. Admin status transitions protected by validated services and audit (Milestone 4)

- **Recommended default:** Remove generic `adminUpdateOrderStatus` direct writes. Admin gets fulfillment-only transition service (`adminUpdateFulfillmentStatus`) with allowed state-machine transitions, captured-payment prerequisites, required reason, and no ability to change payment/refund fields. Financial actions (`PAID`, refunds, cancellation/refund, replay) use dedicated validated services. Every privileged transition writes append-only `OrderTransition` in the same transaction with actor user/role/type, source/action, previous payment/fulfillment state, new state, reason and timestamp; denied attempts are security-logged. The admin dropdown no longer lists `REFUNDED`/`FAILED` as generic targets.
- **Alternatives:** keep generic status update behind `orders:write` (current; authorization alone is insufficient and allows unpaid confirmation/refund bypass/stock inconsistency); allow admin override with warning (still risks silent invariant violations and no audit trail); separate admin-only table (harder to enforce use).
- **Consequences:** prevents accidental/direct invariant bypass and provides audit evidence; requires admin UI/service changes (M4) and ties paid cancel/refund UI to M5 service; operators may need clear error messages and dedicated refund/cancel actions.

### T17. Legacy `createOrder` path disposition (Milestone 4)

- **Current evidence (read-only audit):** `src/services/order.service.ts` exports `createOrder` from a `'use server'` module. It uses the Prisma cart, decrements only `Product.stock` (ignores variant stock), applies coupons, creates PENDING order with no `PaymentAttempt`/Stripe/reservation, and clears the cart. Search across `src/`, `tests/` and `scripts/` found no call sites; importers of `order.service.ts` only use `createOrderFromItems`, `createPaymentIntent`, order read helpers or `trackOrderPublic`. It remains exported, so unused status is not a security guarantee.
- **Recommended default:** In M4, disable/remove production order creation through `createOrder` (fail-closed stub then delete dead Prisma-cart order branch once no caller exists). If the business later needs Prisma-cart/coupon checkout, re-implement it as a caller of the same validated order/payment/inventory service (attempts, reservations, strict verification, totals); never keep its duplicate transaction.
- **Alternatives:** leave it exported/dead (risk of future invocation and invariant bypass); only add a comment/deprecation (not sufficient); route it through the validated service now (more work but compliant if coupon checkout is a real requirement).
- **Consequences:** closing removes an alternate order/stock path and simplifies tax/shipping logic; coupon/Prisma-cart feature would require explicit re-implementation; tests must prove fail-closed or validated delegation; no database migration is needed for the code closure.

### T18. Stripe idempotency-key retention vs application-level idempotency

- **Recommended default:** Treat Stripe idempotency keys as a short-term provider safeguard only. Official Stripe documentation states results are retained for at least 24 hours, after which keys may be pruned; reusing a pruned key may create a new request/object. `PaymentAttempt` rows and unique constraints are the authoritative long-term duplicate-prevention mechanism. A retry after the retention window must first reconcile the existing attempt/session/payment state (stored Session ID or bounded Stripe lookup by metadata/creation window; retrieve Session/PaymentIntent). Only if no session/payment exists and the attempt is still inside retention may the exact same-key create be retried. At/after retention with no established state, mark `needsReview` and alert; never create a new Session merely because a request timed out or the old key may have expired. Any later new attempt must be explicitly created with a new key after the old attempt is resolved/closed and no live payment exists.
- **Alternatives:** assume Stripe keys deduplicate forever (incorrect; duplicate sessions possible after pruning); always create a new session on timeout (can duplicate charges/orders); never retry creation (stuck reservations and poor UX).
- **Consequences:** safe recovery within and after retention; reconciliation needs bounded Stripe lookup/retrieval and manual review path for post-retention ambiguity; application schema/constraints and state transitions carry the real guarantee. Do not conflate documented Stripe behavior with application guarantees.

---

## 2. Business decisions requiring owner approval

### B1. Stock restoration policy for full refunds

- **Recommended default:** **No automatic stock restoration on refund** until a returns/receipt workflow exists (policy A). If the business only refunds pre-shipment cancellations, a guarded auto-restock before shipment (policy B) is acceptable.
- **Alternatives and consequences:**
  - **A. No auto-restock:** stock stays reduced; safe for shipped/used goods; physical returned inventory needs manual adjustment; inventory may understate sellable stock.
  - **B. Auto-restock only when not shipped/delivered (CONFIRMED/PROCESSING):** recovers stock for canceled-before-ship orders; requires strict status checks and reservation transition; risk if status is stale after packing.
  - **C. Restock only when a return is explicitly received:** most accurate; requires return/order-item-return workflow and admin UI not currently present.
  - **D. Auto-restock on every refund:** **not recommended**; refunded shipped/delivered goods can be resold and oversold.
- **Approval needed before:** Milestone 5 refund implementation. Default until then: A.

### B2. Stock restoration policy for partial refunds

- **Recommended default:** Do not adjust stock automatically for a partial refund; restock only explicit returned item quantities once a returns workflow exists. Partial refund amount is not a reliable proxy for returned units.
- **Alternatives:** proportional restock by refund amount (inaccurate with discounts/tax/partial units; not recommended); manual admin adjustment per returned item (acceptable interim); full line restock on partial refund (can inflate stock and oversell).
- **Consequences:** default avoids oversell but requires manual/return process; needs a return-line model to automate later.

### B3. Paid-order cancellation and refunds

- **Recommended default:** Paid orders cannot be canceled by status change alone. M4 removes the generic admin bypass so no direct status write can cancel/refund a paid order. Admin initiates a refund through the dedicated validated service (M5) that calls Stripe with an idempotency key, records a `Refund` row, and transitions states only after verified Stripe confirmation; fulfillment cancellation follows the approved refund policy and is audited in `OrderTransition`.
- **Alternatives:** keep blocking paid cancellation and force Stripe dashboard manual refunds (no audit/link in app); allow status change without refund (dangerous, not recommended); auto-refund on admin cancel (needs clear confirmation UX and policy).
- **Consequences:** consistent money/order state and audit; M4 enforces denial and audit first, M5 delivers the full refund workflow; owner must define whether pre-shipment cancellation is full refund, partial, or store credit and who approves it.

### B4. Paid-after-release / out-of-order payment handling

Scenario: an expiry/failure marked the order FAILED and released stock, then Stripe confirms a captured payment (e.g., race/slow webhook/async method).

- **Recommended default:** Never ignore captured money and never auto-restock twice. M3 strict verification records verified payment evidence, flags the order/attempt `needsReview` with `PAID_AFTER_RELEASE`, stores diagnostics and alerts; it does **not** auto-confirm or change stock. Resolution options for operator: re-reserve stock if available and fulfill under approved policy, or issue full refund through the refund service. Never silently confirm if stock is unavailable.
- **Alternatives:** auto-refund captured payment immediately (customer-friendly, but may surprise a customer who expected goods and requires refund automation); auto-confirm and allow backorder/oversell (inventory risk); ignore event (current behavior-ish; unacceptable because customer charged with no resolution).
- **Consequences:** default requires operator process/alerting and a review state; avoids silent loss or oversell. Owner should choose preferred resolution priority (re-reserve vs auto-refund).

### B5. Checkout Session lifetime and reservation hold

- **Recommended default:** Configure explicit expiry (e.g., 30–60 minutes, within Stripe's min 30 min/max 24h limits) so stock reservation is bounded and reconciliation predictable; keep a grace period before release (e.g., 5–15 minutes after expiry) after Stripe confirmation.
- **Alternatives:** Stripe default lifetime (typically 24h) holds stock too long and delays recovery; very short expiry hurts slow shoppers; extending sessions/reusing reservations adds complexity.
- **Consequences:** default improves stock availability and reconciliation latency; may expire slow checkouts and require customers to restart; owner should consider peak shopping behavior and inventory scarcity. This affects stock availability policy.

### B6. Partial-refund fulfillment behavior

- **Recommended default:** A partial refund does **not** change fulfillment status or automatically cancel the order; it is recorded as `PARTIALLY_REFUNDED` in payment status. Fulfillment continues unless an operator changes it per policy.
- **Alternatives:** treat any refund as cancellation (can strand shipments/customers); block shipment after partial refund until review (safer for high-value disputes but adds friction); allow partial refunds only pre-fulfillment (simpler, restrictive).
- **Consequences:** default preserves customer order delivery while accounting for money returned; owner must define when partial refunds may be issued (goodwill, missing item, price adjustment, return) and whether fulfillment should pause.

### B7. Refund retention and raw webhook payload privacy

- **Recommended default:** Retain sanitized payment/refund/order audit records per accounting needs (typically 7 years or local tax law); retain raw Stripe webhook payloads only 30–90 days for retry/debug, then purge; access restricted. Confirm with local privacy/accounting requirements.
- **Alternatives:** keep raw payloads indefinitely (audit-friendly, higher PII exposure/storage); discard raw payloads immediately after processing (lower exposure, harder replay/debug).
- **Consequences:** default balances replay safety and privacy; requires cleanup job and runbook; legal/accounting owner should set final durations.

### B8. Payment methods and asynchronous payment support

- **Recommended default:** Keep card-only Checkout initially unless owner wants wallets/async methods; if enabling async methods, ensure reconciliation handles `async_payment_succeeded`/`async_payment_failed`, delayed capture and longer expiry.
- **Alternatives:** enable broader Stripe payment methods now (requires webhook/reconciliation coverage for async and possibly manual capture); leave card only (simpler; might reduce conversion).
- **Consequences:** card-only minimizes states; expanding methods requires test-mode E2E updates and possibly more review states.

### B9. Reservation limits and checkout abuse policy

- **Recommended default:** Cap active PENDING checkout attempts per user (e.g., 3) and rate-limit checkout creation (e.g., 10 per 10 minutes per user); return clear 429/409 guidance. Blocking repeat attempts protects limited stock.
- **Alternatives:** no limits (risk of stock hoarding by an authenticated user); stricter account-level purchase limits (business inventory policy); require deposit (not supported).
- **Consequences:** protects inventory availability; high-intent users or shared networks may hit limits; thresholds should be approved by owner based on catalog scarcity.

### B10. Confirmation/customer communication behavior

- **Recommended default:** Order confirmation email intent is committed atomically in M3 as an `OutboxMessage` in the same DB transaction as verified `PAID/CONFIRMED`; a worker sends it asynchronously once via Resend with a stable dedupe/idempotency key, bounded retries and dead-letter alert. It is never sent on order creation, and email-provider failure never rolls back or corrupts payment confirmation. Partial/full refund notification content (if any) is a business choice; success page stays DB-authoritative.
- **Alternatives:** send "order received" email at pending creation (could confuse as confirmation; not recommended unless clearly unpaid); send inline after DB update (current; can lose email after crash/provider failure); no refund customer email (lower complexity; support burden).
- **Consequences:** default avoids lost/false/duplicate confirmation emails and keeps payment independent of Resend; requires outbox worker (M3) and Resend configuration; missing key leaves emails queued/blocked with alert while payment remains confirmed; owner should provide email copy/branding for refund notifications.

### B11. Reconciliation run schedule and alert thresholds

- **Recommended default:** Scheduled job every 5 minutes for stale attempts/webhook retries/expired sessions; hourly broader audit; alert if no successful run in 15 minutes, any DEAD_LETTER event, PENDING order older than 15 minutes, or mismatch needs review.
- **Alternatives:** less frequent (lower cost/load, slower recovery); more frequent (faster recovery, potentially more Neon cold-start/compute cost); real-time queue (overkill now).
- **Consequences:** default gives bounded recovery with low load; owner should approve acceptable reservation-hold duration and on-call/alert destination (email/Slack/etc.) because no monitoring integration currently exists.

---

## 3. Approval checklist

| ID | Owner decision | Recommended default | Blocks |
| -- | -------------- | ------------------- | ------ |
| B1 | Full refund stock policy | A: no auto-restock until returns exist | Milestone 5 |
| B2 | Partial refund stock policy | No automatic restock | Milestone 5 |
| B3 | Paid-order cancellation/refund workflow | Admin refund via Stripe with idempotency + record; no direct status cancel | Milestones 4 (deny/audit) and 5 (refund service) |
| B4 | Paid-after-release resolution | Verify evidence, flag needsReview, no stock change, operator chooses re-reserve or refund | Milestones 3, 4, 6 policy |
| B5 | Session lifetime / reservation hold | 30–60 minutes + short grace | Milestone 2 |
| B6 | Partial refund fulfillment behavior | Keep fulfillment unchanged unless operator decides | Milestone 5 |
| B7 | Raw webhook payload retention | 30–90 days raw; longer sanitized audit | Milestones 3 / 7 cleanup |
| B8 | Payment methods scope | Card-only initially | Milestone 8 scoping |
| B9 | Checkout reservation limits | Cap pending attempts + rate limit | Milestones 2 / 7 |
| B10 | Customer emails | Transactional outbox in M3; confirmation once after verified paid; refund email optional | Milestone 3 |
| B11 | Schedule/alerts destination | 5-minute proposed job; alert channel TBD | Milestones 6 (schedule) / 7 (alerting) |

---

## 4. Revision history

| Revision | Date | Summary |
| -------- | ---- | ------- |
| 1 | 2026-12-15 | Initial technical and business decision register for baseline `071d190`. |
| 2 | 2026-12-15 | Synchronized with architecture Revision 2: T10 moved transactional email outbox to mandatory M3; added T15 strict verification before PAID/CONFIRMED, T16 admin transition protection and audit, T17 legacy `createOrder` closure, T18 Stripe idempotency retention vs application authority; updated T1/T3/T4/T7/T8/T11/T14, business decision milestone references B3/B4/B10/B11, Neon scheduler caveats and approval checklist. Recommendations remain proposals; no implementation was performed. |

Technical decisions T1–T18 can proceed on engineering approval after review; no production migration or dependency install is authorized by this document.

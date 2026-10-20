# Scenekiln credits ledger, metering, and purchase flow — implementation spec

> [!NOTE]
> **Historical Spec Notice:** This specification documents an early design proposal that considered SQLite. In the production implementation, all billing and credit ledger transactions live directly in PostgreSQL (`billing_transactions` table; see `src/billing/ledger.ts`), maintaining a unified relational datastore with zero SQLite dependency.

Status: superseded by PostgreSQL implementation (`src/billing/ledger.ts`).

## 0. Blocking dependency — read this first

Scenekiln has no user/account model today (verified in src/, see the prior code audit). A credit
ledger needs an account_id to attach balances to. This spec makes the ordering explicit
instead of inheriting it silently:

**Decision: this spec depends on the identity/auth work (identity/auth) having landed an `accounts`
table with a stable `account_id` (integer or uuid, primary key) before section 2 onward
can be implemented.** Section 1 (schema) can be written and migrated in the same PR that
introduces `accounts`, since the ledger's foreign key needs the table to exist.

Until the identity/auth work lands, do NOT build a placeholder single-account model and wire the app
to it — the identity-scope decision's default answer (private/invited friends, thin identity) means real
accounts are coming soon and a placeholder would be thrown away, not migrated. If this
spec is picked up before the identity/auth work is done, block it as a dependency, don't route around it.

This spec assumes `accounts(id, email, email_verified_at, created_at)` exists, matching
the identity substrate the identity-scope decision/the identity/auth work are scoped to produce. If the actual accounts
table differs (extra columns, different PK type), adjust the FK type only — nothing else
here depends on account internals beyond a stable numeric/uuid id.

## 1. Datastore decision

**Decision: SQLite, scoped to accounts + credits only.** Campaigns/sessions stay JSON.

Rationale: the existing pattern (per-entity JSON files, read-time migration functions,
no schema-versioned runner — see campaign-manager.ts `migrateCharacter()`,
session-manager.ts `parsePersistedSession()`) has no atomic multi-row transaction, no
indexed lookup by account, and no safe read-modify-write. A ledger needs all three:
- Concurrent debits from two campaigns/sessions must not race (single sequential queue
  today per RecordingController, but reconciliation sweeps and admin adjustments run
  out-of-band and must not double-apply).
- Webhook idempotency needs a unique-constraint check-and-insert, which JSON files can't
  do atomically without an external lock.
- Balance queries and admin ledger history need indexed lookup by account_id, not a full
  directory scan.

Introduce `better-sqlite3` (synchronous, single dependency, no separate server process,
matches this app's "personal app, keep it simple" ethos noted in config.ts). DB file:
`data/credits.db` (bind-mounted alongside existing `data/` tree, survives restarts and
container rebuilds the same way `data/settings.json` does).

Migration mechanism: a numbered `.sql` folder + a ~15-line runner, since none exists
today. `migrations/0001_accounts.sql` (from the identity/auth work), `migrations/0002_credits.sql`
(this spec). Runner: on startup, read `migrations/*.sql` in filename order, track applied
ones in a `schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT)` table, run any
not yet applied inside a transaction. ~15 lines total — don't reach for a migration
framework dependency for this.

## 2. Data model

### 2.1 Ledger table (append-only)

```sql
-- migrations/0002_credits.sql
CREATE TABLE credit_ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id    INTEGER NOT NULL REFERENCES accounts(id),
  delta         INTEGER NOT NULL,              -- positive=credit, negative=debit; never 0
  reason        TEXT NOT NULL CHECK (reason IN (
                  'purchase', 'grant', 'generation_debit', 'generation_reserve',
                  'generation_release', 'refund', 'admin_adjust'
                )),
  external_ref  TEXT,                          -- webhook event id, generation_id, admin note id
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_credit_ledger_account ON credit_ledger(account_id, created_at);
CREATE UNIQUE INDEX idx_credit_ledger_external_ref
  ON credit_ledger(external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE credit_balance (
  account_id  INTEGER PRIMARY KEY REFERENCES accounts(id),
  balance     INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
```

`credit_balance` is a derived cache, not a second source of truth: every write to
`credit_ledger` updates it in the same SQLite transaction (`BEGIN IMMEDIATE`; insert
ledger row; `UPDATE credit_balance SET balance = balance + :delta, updated_at = ...`;
`COMMIT`). If the two ever disagree, `credit_balance` is rebuilt by
`SELECT account_id, SUM(delta) FROM credit_ledger GROUP BY account_id` — this recompute
path is the reconciliation tool of last resort and should be a one-off script, not
something the app runs routinely.

**Why a ledger, not a mutable counter:** a counter can't answer "why does this account
have 3 credits" or support a partial-reversal refund without inventing a second table
anyway. Every credit-affecting event (purchase, free grant, spend, refund, manual
adjustment) is auditable, replayable, and independently reconcilable against the payment
provider's own records only if it's an immutable row. This is also required by the admin
audit-log requirement in the roles spec (append-only, actor/target/reason/amount/
resulting-balance) — the ledger IS that audit log for credits; don't build a second one.

The `idx_credit_ledger_external_ref` unique partial index is the entire mechanism for
purchase-webhook idempotency (section 4.3) and reservation double-release protection
(section 3) — a duplicate insert throws a UNIQUE constraint error, which the caller
catches and treats as "already applied, no-op."

### 2.2 Reason semantics
- `purchase` — credit from a completed payment webhook. `external_ref` = provider event id.
- `grant` — free starter allowance or other non-purchase credit. `external_ref` = `starter:<account_id>` (enforces "once per account" via the unique index).
- `generation_reserve` — negative, taken before calling the image provider.
- `generation_release` — positive, reverses a `generation_reserve` on failure/timeout. `external_ref` = `release:<generation_id>` (unique index blocks double-release).
- `generation_debit` — currently unused as a separate step under reserve-then-commit (the reserve IS the debit; see 3.1) — kept in the enum for the future case of switching models, and because the task body's schema explicitly asked for it.
- `refund` — admin-triggered reversal of a `generation_reserve` that was NOT auto-released (i.e. the generation "succeeded" technically but was subjectively garbage). `external_ref` = `generation_id`.
- `admin_adjust` — any other manual admin credit change (positive or negative) with a mandatory reason, stored in a separate `admin_action_log` table per the roles spec (section 7).

## 3. Balance check + debit flow at the generation call site

File: `src/pipeline/chunk-processor.ts`. Confirmed from the prior code audit's investigation
(re-verified against the live file — line numbers match: `processChunk()` at line 54,
`session.setImageGenStatus("GENERATING")` at line 172, `generateImageWithModerationFallback()`
call at line 220, success path `setImageGenStatus("COMPLETE")` at line 230, failure path
`setImageGenStatus("FAILED")` + `handleFailure()` at lines 233-234).

**Decision: reserve-then-commit**, matching the policy doc. Rationale over debit-on-success:
- The single-queue processing model (RecordingController, one chunk in flight at a time)
  means true concurrent debits from normal operation don't happen today — but the known
  gap (container restart mid-`GENERATING_IMAGE`, documented in the platform-architecture
  skill) means a request can be abandoned with no completion signal at all. Debit-on-success
  can't distinguish "still running" from "silently died" — nothing ever fires. Reserve-then-
  commit makes the abandoned case visible as a stuck reservation that reconciliation can find.
- Reserve-then-commit also matches "the reserve IS effectively the debit" for the common
  case (provider call succeeds), while giving a clean release point for the failure case
  without a second debit/refund round-trip.

### 3.1 Flow

1. **Pre-check + reserve** — in `processChunk()`, immediately before line 169's
   `session.updateChunk(chunk.id, { status: "GENERATING_IMAGE", ... })` (right after the
   `if (!analysis.generate_image)` early-return, before reference-image/prompt work):
   - `SELECT balance FROM credit_balance WHERE account_id = ?` (default row balance 0 if
     missing — insert-or-ignore on account creation, see section 5).
   - If `balance < 1`: do NOT reserve. Set chunk status to `OUT_OF_CREDITS` (new terminal-ish
     status, see section 6) instead of `GENERATING_IMAGE`, skip the generation call entirely,
     and return — this is the short-circuit the policy doc calls "graceful text-only
     degradation."
   - If `balance >= 1`: insert `credit_ledger(delta=-1, reason='generation_reserve',
     external_ref='reserve:<generation_id>')` inside a transaction that also decrements
     `credit_balance`. `generation_id` is a UUID minted at this point and threaded through
     the rest of `processChunk()` (it does not exist as a concept in the app today — this
     spec introduces it as the join key between a chunk and its ledger entries; store it on
     the chunk record so a later admin lookup by chunk maps to ledger rows).
   - Proceed to line 172 and onward as today.

2. **Commit on success** — after `generateImageWithModerationFallback()` returns
   successfully (~line 220-227, before or after `writeFile(imagePath, ...)`, matching the
   investigation's recommended hook): no additional ledger write. The reservation from
   step 1 already represents the debit. This guarantees exactly-one-debit regardless of
   which moderation-retry attempt succeeded, since the reserve happened once, before either
   attempt, per chunk — not per provider call.

3. **Release on failure** — in the existing catch block (lines 232-234, where
   `session.setImageGenStatus("FAILED")` and `handleFailure()` already run): insert
   `credit_ledger(delta=+1, reason='generation_release', external_ref='release:<generation_id>')`.
   The unique index on `external_ref` makes this idempotent — if `handleFailure` is somehow
   invoked twice for the same generation (it isn't today, but don't rely on that staying
   true), the second insert throws, caught and ignored as already-released.

4. **Reconciliation sweep for the restart-abandonment gap** — a scheduled job (reuse
   whatever interval-timer mechanism the app already has, e.g. alongside the existing
   heartbeat-timeout watchdog pattern in RecordingController) that runs on startup and
   every N minutes: find chunks with `status = 'GENERATING_IMAGE'` whose `updated_at` is
   older than the 120s provider timeout plus a safety margin (recommend 5 minutes total).
   For each, treat as abandoned: set chunk status to `FAILED`, insert the same
   `generation_release` ledger entry as step 3 (idempotent via the unique index — safe even
   if the entry already exists from a normal failure path that just hadn't updated the
   chunk status yet), log it distinctly (e.g. `reconciled_stuck_generation`) so it's visible
   in metrics apart from genuine provider failures.

### 3.2 Concurrency safety
All ledger writes go through one function, `applyLedgerEntry(accountId, delta, reason,
externalRef)`, which wraps the insert + balance update in a single `BEGIN IMMEDIATE ...
COMMIT` SQLite transaction (better-sqlite3 supports this synchronously — no async
interleaving inside the transaction, so no other write can partially observe it). Every
call site in this spec (reserve, release, refund, admin_adjust, purchase, grant) must go
through this one function — no other code path writes to `credit_ledger` or
`credit_balance` directly. `BEGIN IMMEDIATE` takes the write lock upfront, which is what
prevents two reservations from both reading a stale balance and both proceeding when only
one credit remains (SQLite's default deferred transactions would allow that race).

## 4. Purchase flow

Provider: Lemon Squeezy (per the operator's payments research, MoR, 5%+$0.50, chosen because
Stripe direct is unavailable for an Israel-based seller).

### 4.1 Checkout initiation
New route `POST /api/credits/checkout` (authenticated — requires the auth middleware from
the identity/auth work). Body: `{ pack: '75' | '200' | '500' }` (server maps to the fixed price/credit
pairs from the policy doc: 75/$10, 200/$24, 500/$55 — never trust a client-supplied price).
Server creates a Lemon Squeezy Checkout via their API with `custom_data: { account_id,
pack }` embedded (Lemon Squeezy passes custom_data through to the webhook unchanged — this
is how the webhook maps a payment back to an account without a separate pending-order
table). Returns the checkout URL for the client to redirect to.

### 4.2 Webhook handler
New route `POST /api/webhooks/lemonsqueezy`, unauthenticated (webhooks can't carry your
app's session), but signature-verified (see 4.3). Listens for `order_created` (or
`subscription_payment_success` if ever adding subscriptions — not in v1 per the policy
doc's "no subscription in v1" decision).

### 4.3 Signature verification
Lemon Squeezy signs webhook payloads with HMAC-SHA256 using a per-store signing secret
(configured in their dashboard, stored here as `LEMONSQUEEZY_WEBHOOK_SECRET` env var).
Verify: compute HMAC-SHA256 of the raw request body with the secret, compare to the
`X-Signature` header using a constant-time comparison (Node's `crypto.timingSafeEqual`,
not `===`). Reject with 401 on mismatch before touching the ledger. Must read the raw
body for the HMAC (Express's default JSON body-parser reserializes and breaks the
signature match — mount this one route with `express.raw({ type: 'application/json' })`
ahead of the global JSON parser).

### 4.4 Idempotency — never double-credit a replayed webhook
Lemon Squeezy retries webhooks on non-2xx responses and can also legitimately redeliver.
Use the ledger's own unique-`external_ref` index as the idempotency mechanism — no
separate "processed webhooks" table needed:
- `external_ref = 'lsq_order:<order_id>'` (Lemon Squeezy's order id, stable across
  redeliveries of the same event).
- On webhook receipt: verify signature, extract `account_id`/`pack`/`order_id` from
  `custom_data`, look up the credit amount for `pack`, call `applyLedgerEntry(account_id,
  +credits, 'purchase', 'lsq_order:<order_id>')`.
- If the insert throws the unique-constraint error, catch it, log
  `webhook_duplicate_ignored`, and still return 200 (so Lemon Squeezy stops retrying — a
  non-2xx on a duplicate would cause needless retry storms).
- Always return 200 quickly (webhook handler does the ledger write only — no slow work in
  the handler); Lemon Squeezy has a response-time budget and will treat a timeout as a
  failure and retry, which is fine given idempotency but should be avoided as routine
  behavior.

### 4.5 Reconciliation for a dropped webhook
If the webhook never arrives (network issue, Lemon Squeezy outage, server was down),
the user pays but sees no credits. Reconciliation: a scheduled job (daily is enough —
this is not the hot path) that calls Lemon Squeezy's Orders API for orders in the last
N days (7 is enough given typical webhook retry windows), matches each `order_id` against
`credit_ledger.external_ref = 'lsq_order:<id>'`, and for any order paid-but-missing,
applies the same `applyLedgerEntry` call the webhook would have made. This reuses the
exact same idempotency key, so running it is always safe even if some of those orders
did get credited via webhook already — no double-credit risk, no separate "already
reconciled" bookkeeping needed.

## 5. Free starter allowance

**When issued:** at account creation, tied to email verification per the policy doc ("10
free credits once per verified email" — issued on verification, not on signup, to avoid
farming unverified accounts). This means the account-creation flow from the identity/auth work needs
one hook: on the transition to `email_verified_at IS NOT NULL`, call
`applyLedgerEntry(account_id, +10, 'grant', 'starter:<account_id>')`. The
`starter:<account_id>` external_ref is globally unique per account (not per event), so
the unique index enforces "once per account" for free even if the verification handler
somehow fires twice.

**Dependency flag:** this hook lives in whatever code the identity/auth work delivers for account
creation/verification — this spec does not create that flow, it specifies the one call
that must be added to it. If the identity/auth work's implementation doesn't have an explicit
"transition to verified" event, add one; don't scatter the grant call across every route
that could plausibly be "the moment verification completes."

Also insert a `credit_balance` row (balance 0) at raw account creation (before
verification) so `SELECT balance FROM credit_balance WHERE account_id = ?` never needs a
"missing row = 0" special case in the hot path — one `INSERT OR IGNORE` in the account
creation flow.

## 6. User-facing surface

- **Balance display:** small persistent element in the main app UI (top nav or similar —
  match whatever chrome Scenekiln already has around the settings icon) reading
  "N credits", refreshed on any chunk completion/failure event alongside the existing SSE
  `/events` stream (add a `credits.balance` event type, or piggyback on chunk-status
  events — don't poll).
- **Low-balance warning:** at balance <= 10 (policy doc threshold), show a non-modal
  banner (per the policy doc's rejection of hard stops/modals): "Running low on image
  credits (N left). [Buy more]" — dismissible per session, re-shown next session while
  still under threshold.
- **Out-of-credits message:** when a chunk hits the `OUT_OF_CREDITS` path (section 3.1
  step 1), the chunk's scene/recap text still generates and displays normally (core app
  stays free) but the image slot shows: "Out of image credits — this scene continues in
  text only. [Buy more credits]" with the buy link going to the checkout flow (section 4.1,
  opening the pack-selection UI, not defaulting to one pack).
- **New chunk status:** add `OUT_OF_CREDITS` to the chunk status enum (alongside existing
  `TRANSCRIBING`/`ANALYZING`/`GENERATING_IMAGE`/`FAILED`/`COMPLETE` etc. — check
  `src/types.ts` for the exact current enum and extend it there). It is a terminal status
  for the image-gen sub-flow only, not for the whole chunk pipeline (transcript/analysis
  results are retained as normal).

## 7. Admin surface

Per the admin roles spec (e28c9f3), hooked into whatever auth middleware the identity/auth work
delivers. All routes below require the `admin` role via that middleware; a non-admin
request gets a clean 403.

- `GET /api/admin/accounts/:id/balance` — current balance from `credit_balance`.
- `GET /api/admin/accounts/:id/ledger` — paginated `credit_ledger` rows for that account,
  newest first (uses `idx_credit_ledger_account`).
- `POST /api/admin/accounts/:id/adjust` — body `{ amount: integer (nonzero), reason: string
  (required, non-empty) }`. Calls `applyLedgerEntry(id, amount, 'admin_adjust',
  'admin:<new admin_action_log id>')`. Reject with 400 if `reason` is empty — this is the
  only path for "garbage generation" credit-back per the policy doc, so it must never be
  possible to bypass the reason requirement.
- Every `admin_adjust` call also writes to the roles-spec's `admin_action_log` table
  (actor_user_id, target_user_id, action='credit.grant'|'credit.refund' by sign of amount,
  amount, resulting balance, reason, timestamp, related_generation_id if the admin is
  adjusting for a specific bad generation). This table is owned by the identity/auth work's audit
  logging work, not duplicated here — this spec's ledger write and that audit write happen
  in the same transaction/request so they can never disagree about whether an adjustment
  happened.

## 8. Observability

Emit metrics (reuse whatever metrics/logging mechanism the app already has — check for an
existing stdout-JSON-lines pattern like `src/llm/logging.ts` before introducing a new
one; this spec assumes structured log lines are sufficient, no new metrics infra):
- `generation.attempted` / `generation.succeeded` / `generation.failed` (with reason: 
  provider_error | timeout | moderation_exhausted | out_of_credits) — per chunk.
- `credits.consumed` (count=1) on every `generation_reserve` that is not later released.
- `credits.released` on every `generation_release`.
- `credits.purchased` (amount, pack, order_id) on every successful webhook/reconciliation
  credit.
- `credits.refunded` / `credits.admin_adjusted` (amount, reason) on admin actions.
- `provider.cost_usd` — log the known per-image COGS ($0.0591 baseline per the cost-basis
  research) alongside every successful generation, so `SUM(credits_sold * price_per_credit)
  - SUM(provider.cost_usd)` gives real margin instead of the assumed 40-46%, catching drift
  early if OpenRouter pricing or the model changes.

These can start as structured log lines grepped into a periodic report; don't build a
dashboard before there's enough volume to need one.

## 9. Test plan

- **Ledger arithmetic (unit):** `applyLedgerEntry` updates both `credit_ledger` and
  `credit_balance` atomically; balance recompute from `SUM(delta)` matches the cached
  value after a sequence of purchase/grant/reserve/release/refund/admin_adjust entries.
- **Webhook idempotency (integration):** send the same signed webhook payload twice;
  assert exactly one `purchase` ledger row and balance incremented exactly once; assert
  second call still returns 200.
- **Signature rejection:** malformed/missing/wrong-secret signature returns 401 and writes
  nothing to the ledger.
- **Concurrent-generation race (integration):** two reserve calls fired concurrently
  against an account with balance=1; assert exactly one succeeds (balance goes to 0, one
  `generation_reserve` row) and the other observes `balance < 1` and takes the
  `OUT_OF_CREDITS` path — this is the test that actually exercises the `BEGIN IMMEDIATE`
  locking from section 3.2, so it must genuinely race two calls, not just call the
  function twice sequentially.
- **Out-of-credits path (integration):** account at balance=0, run a chunk through
  `processChunk()`; assert chunk status is `OUT_OF_CREDITS`, no `generation_reserve` row
  is written, no call is made to the image provider (mock/spy it), and transcript/analysis
  results are still produced normally.
- **Reconciliation sweep:** a chunk artificially left at `GENERATING_IMAGE` with a stale
  `updated_at`; run the sweep; assert it becomes `FAILED`, one `generation_release` row
  exists, and running the sweep again is a no-op (no duplicate release, no error surfaced
  from the caught unique-constraint case).
- **Admin adjust reason requirement:** `POST /api/admin/.../adjust` with empty/missing
  `reason` returns 400 and writes nothing.

## 10. Rollout

Per the task's specified rollout, matching the policy doc's abuse-prevention framing:

1. **Phase 1 — metering only, no enforcement.** Ship the ledger, reserve/release flow,
   and observability with every account granted an effectively unlimited balance (e.g.
   seed a large `grant` entry, or a feature flag that skips the balance check entirely
   while still writing reserve/release entries as if enforced). Goal: validate that
   `credits.consumed` counts match actual generations 1:1 with no double-counting or
   missed events, before real credits or money are at stake. Run this against the operator's own
   usage for a real session or two.
2. **Phase 2 — enable enforcement.** Flip the balance check on (remove the unlimited
   grant / feature flag). Free starter allowance active. No purchases yet — running out
   just means text-only degradation, which is a safe failure mode to validate live.
3. **Phase 3 — enable purchases.** Turn on the checkout route and webhook handler once
   phases 1-2 have run cleanly. This is also the point where admin refund/adjust tooling
   (section 7) must already be live, since real money makes support requests real.

Each phase is a config flag flip, not a code branch — build the enforcement check as
`if (config.creditsEnforced && balance < 1)` from day one so phase 1→2 is a deploy-time
toggle, not a follow-up code change.

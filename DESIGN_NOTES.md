# Design notes — mechanisms → interview talking points

Holdfast is a small surface with a high concentration of the concurrency- and
money-movement problems that come up in **payments (Stripe-shaped)** and
**quick-commerce (Zepto/Blinkit-shaped)** interviews. This doc maps each
mechanism to the problem it solves and to the **specific test/file that proves
it** — so every claim below is checkable, not asserted.

Run `npm test` (needs a real Postgres) to execute the proofs; run
`npm run bench` / `npm run bench:sharded` for the throughput claims.

> Citation note: claims tagged **(PR #4)** describe the idempotency-expiry edge,
> which lands with [PR #4](https://github.com/Shailesh93602/holdfast/pull/4)
> (`fix/idempotency-expired-replay`). The line numbers for those are valid once
> #4 is merged to `main`; everything else is on `main` today.

---

## 1. Three lock strategies — and when each wins

**File:** [`src/domain/strategies.ts`](src/domain/strategies.ts) ·
**Proof:** [`test/concurrency.test.ts`](test/concurrency.test.ts) (6 tests, 500 buyers @ 50 units ×3 strategies) ·
**Numbers:** [`src/bench.ts`](src/bench.ts) via `npm run bench 2000 3`

| Strategy | Mechanism (exact SQL) | When it wins | Interview hook |
|---|---|---|---|
| **atomic** | `UPDATE … SET available = available - qty WHERE sku = ? AND available >= qty` — the `WHERE` *is* the guard, one round trip, no app-side read (`decrementAtomic`, `strategies.ts:23`) | Single hot row, high contention. The default. | "Push the invariant into the write predicate; let the DB serialize." Stripe balance debits, Zepto last-unit decrement. |
| **pessimistic** | `SELECT … FOR UPDATE` then `UPDATE` (`decrementPessimistic`, `strategies.ts:45`) | When you must read-then-decide under a held lock, or lock **multiple** rows in one txn (baskets). | "Explicit lock, easy to reason about, serializes the row — the cost is the lock window." |
| **optimistic** | read `version`, CAS `UPDATE … WHERE version = ? AND available >= ?`, retry on miss, cap 20 (`decrementOptimistic`, `strategies.ts:71`) | Contention **spread across many rows** (low per-row collision). | "No lock held across the read; degrades to retry storms when everyone hits the same row." |

**The measured trade-off** (`npm run bench 2000 3`, one hot row, full `reserve()` path):
atomic ≈ pessimistic (both serialize the row efficiently), optimistic trails at
**~2.0 CAS attempts/win** because it retries every lost race. The reproducible
takeaway is the *ordering*, not the absolute res/s — explicitly framed that way
in the README. The `avg CAS attempts/win` column is the evidence optimistic is
retrying, not the wall-clock number.

> Talking point: "There's no universally fastest strategy — it's a function of
> the contention *distribution*. Same-row → atomic/pessimistic. Spread → optimistic.
> Holdfast benchmarks all three on the identical workload so the trade-off is
> measured, not folklore."

---

## 2. Fixed-order basket locking — deadlock-free multi-SKU reservation

**File:** [`src/domain/basket.ts`](src/domain/basket.ts) ·
**Proof:** [`test/basket.test.ts`](test/basket.test.ts) — *"no deadlock when baskets lock overlapping SKUs in OPPOSITE order"* (100 concurrent baskets, 2 shared SKUs, opposite order) + *"all-or-nothing rollback"*

The classic deadlock: cart A locks `[milk, eggs]`, cart B locks `[eggs, milk]`
concurrently → A holds milk waiting eggs, B holds eggs waiting milk → Postgres
aborts one with `deadlock detected`. The fix is one line of discipline:
**acquire rows in a single global order**, sorted by SKU (`basket.ts:36`,
`mergeBySku(...).sort(...)`), inside one transaction. No two baskets can request
the same pair of locks in opposite order, so no wait cycle can form. All-or-nothing:
any out-of-stock line rolls the whole basket back (`basket.ts:45-48`).

> Talking point: "Deadlock freedom isn't a Postgres feature you turn on — it's an
> invariant you maintain by always acquiring resources in a total order. Same
> principle as lock-ordering in kernels; here it's `ORDER BY sku`." Directly maps
> to a quick-commerce multi-item cart checkout.

---

## 3. Idempotency — UNIQUE constraint + the perishable-result edge

**File:** [`src/domain/reservation.ts`](src/domain/reservation.ts) ·
**Proof:** [`test/idempotency.test.ts`](test/idempotency.test.ts) — sequential dedup, *"same key fired 100× CONCURRENTLY → exactly one reservation"*, and **(PR #4)** *"a key whose hold already expired is NOT replayed as a live reservation"*

**Base idempotency (on `main`):** order placement carries an `Idempotency-Key`;
`orders.idempotency_key` has a UNIQUE constraint. The whole reservation —
idempotency check + decrement + order insert — is **one transaction**
(`reservation.ts:30-70`), so a key that loses the insert race hits `23505`, the
transaction rolls back *including its decrement*, and we return the winner's order
(`isUniqueViolation`, `reservation.ts:82-90`). Net: exactly one reservation per
key, proven with 100 concurrent identical requests.

**The expiry edge (HLD-3 / PR #4):** the dedup short-circuit must reflect the
**current state** of the deduplicated resource, not merely that the key existed.
A naive `SELECT id WHERE idempotency_key = ?` happily replays a `RELEASED`
order — a hold that already hit its 2-min TTL and returned its stock to the pool
— telling the caller they hold a live reservation for stock that's gone. The fix
makes the dedup **status-aware** (`reservation.ts:32-54`): `HELD`/`CONFIRMED`
dedup as before; `RELEASED` fails closed with `RESERVATION_EXPIRED`
(`src/domain/types.ts`), mapped to **HTTP 410 Gone** at the edge
(`src/server.ts`). No schema change — the replay short-circuits before any insert,
so the UNIQUE constraint is never even reached.

> Talking point (Stripe-shaped): "An idempotency key whose *result* is perishable
> (a timed hold, a reservation, a quote) can't be naively replayed. The dedup has
> to return the resource's current truth, not its historical existence. That edge
> is what separates a correct idempotency layer from a toy one."

---

## 4. Hot-SKU sharding — ~3.5× throughput on a viral row

**File:** [`src/domain/sharded.ts`](src/domain/sharded.ts) ·
**Proof:** [`test/sharded.test.ts`](test/sharded.test.ts) — *"sells every unit across shards (fallback) and never oversells"* + *"never oversells when buyers far exceed stock"* ·
**Numbers:** [`src/sharded-bench.ts`](src/sharded-bench.ts) via `npm run bench:sharded 2000 3`

A single inventory row is a single lock — the ceiling on a viral SKU. Split that
SKU's stock across **N shard rows**; a reservation hits a *random* shard
(`randomInt`, `sharded.ts:49`) and falls back through the rest, so it only fails
when *every* shard is empty (`sharded.ts:52-62`). Concurrent buyers now contend
on N locks instead of one.

Measured curve (relative, same machine): 1→~1.0×, 4→~2.0×, 16→~3.3×,
64→~3.3× (plateau — pool/CPU bound). The honest claim is the **shape** (≈3.5×
before diminishing returns), not absolute res/s — and the sharded number times
the bare `reserveSharded` UPDATE, *not* the full `reserve()` path, so it's
deliberately not comparable to the strategy table (the README calls this out).
Aggregate correctness is preserved: total stock = Σ shards, fallback sells every
unit, no shard goes negative.

> Talking point: "Sharding a hot key trades a tiny bit of fairness/locality for a
> ~3× throughput lift, and it plateaus where you go pool/CPU bound. The bench shows
> the plateau honestly rather than claiming linear scaling." Flash-sale / viral-SKU
> scenario for quick-commerce.

---

## 5. Chaos / fail-closed — correctness survives violent transaction kills

**File:** [`src/domain/reservation.ts`](src/domain/reservation.ts) (single-txn rollback) + pool error handling ([`test/chaos.test.ts:9-14`](test/chaos.test.ts)) ·
**Proof:** [`test/chaos.test.ts`](test/chaos.test.ts) — 400 buyers stampede while a killer loops `pg_terminate_backend` on their active backends

The test runs 400 buyers at 50 units while a concurrent loop violently terminates
their backends mid-flight (`killActiveBuyers`, `chaos.test.ts:25-36`). Because each
reservation is one transaction, a killed connection **rolls back** — no phantom
decrement. The invariants hold every run (`chaos.test.ts:83-87`):
`winners ≤ stock`, `available = stock - winners ≥ 0`, `reserved = winners`,
`held = winners`. The pool swallows backend-teardown errors
(`pool.on("error", () => {})`) so a dropped connection can't crash the process.

> Talking point: "Fail-closed means a partial failure can only *under*-sell, never
> over-sell. The DB's atomic rollback is the safety net; the app just has to keep
> each money-moving effect inside one transaction and not crash on connection loss."

The `available INTEGER NOT NULL CHECK (available >= 0)` column constraint is the
final backstop — even a buggy strategy aborts the txn instead of overselling.

---

## 6. CAS-contention metric — the leading indicator before lost sales

**File:** [`src/infra/metrics.ts`](src/infra/metrics.ts) (`casRetriesTotal`, `qc_cas_retries_total`) + increment in [`src/domain/strategies.ts:99`](src/domain/strategies.ts) ·
**Proof:** [`test/metrics.test.ts`](test/metrics.test.ts) — *"qc_cas_retries_total increments on lost CAS races, with no oversell"* (HLD-2)

The repo already had `qc_optimistic_cas_attempts`, but it's a histogram recorded
only at the **HTTP layer** (`server.ts:60`) and only for **successful**
reservations — so contention was invisible on the basket path and, critically, on
the `RETRY_EXHAUSTED` failures that *are* dropped sales. `qc_cas_retries_total` is
a no-label counter incremented from **inside** the strategy on every lost CAS race
(`strategies.ts:99`), so it captures contention on every path and even when nothing
ultimately succeeds. The test fires 100 concurrent optimistic buyers on one hot row
stocked so all win (measures contention, not stock-outs), asserts the counter moved
(`after > before`, ~104 retries observed), and that the no-oversell invariant still
holds.

> Talking point: "On a hot SKU, `rate(qc_cas_retries_total)` climbs *before*
> reservations start failing with `RETRY_EXHAUSTED` — it's the leading indicator you
> page on, the difference between catching contention and noticing it as lost orders.
> No labels → safe for `rate()` alerting, no cardinality blowup."

---

## Claim → proof map (quick reference)

| Claim | Code | Test / command |
|---|---|---|
| 3 strategies, correct under 500 buyers @ 50 | `src/domain/strategies.ts` | `test/concurrency.test.ts` (6) |
| Strategy trade-off measured (optimistic ~2.0 CAS/win) | `src/bench.ts` | `npm run bench 2000 3` |
| Basket locking is deadlock-free | `src/domain/basket.ts:36` | `test/basket.test.ts` "opposite order" |
| Basket all-or-nothing rollback | `src/domain/basket.ts:45-48` | `test/basket.test.ts` "all-or-nothing" |
| Idempotency: 100× concurrent → 1 reservation | `src/domain/reservation.ts:82-90` | `test/idempotency.test.ts` "100× CONCURRENTLY" |
| Expired hold not replayed as live (PR #4) | `src/domain/reservation.ts:45-46`, `types.ts`, `server.ts:28` | `test/idempotency.test.ts` "already expired… NOT replayed" |
| Hot-SKU sharding ~3.5× + no oversell | `src/domain/sharded.ts` | `test/sharded.test.ts` (2) · `npm run bench:sharded 2000 3` |
| Fails closed under ~100 killed txns | `src/domain/reservation.ts` (single-txn) | `test/chaos.test.ts` |
| CAS contention observable (leading indicator) | `src/infra/metrics.ts`, `src/domain/strategies.ts:99` | `test/metrics.test.ts` |

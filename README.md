# Holdfast

> *hold·fast* — a firm grip that won't let go.

An inventory-reservation engine that **never oversells under concurrency** — a core correctness problem in quick-commerce (Zepto / Blinkit / Instamart). It implements and **benchmarks three concurrency-control strategies** against real Postgres, with idempotent order placement, a reservation lifecycle, and Prometheus observability.

This is a focused backend, not a CRUD app. The interesting part is the concurrency correctness — and it's **proven by tests**, not claimed.

> **[DESIGN_NOTES.md](DESIGN_NOTES.md)** — each mechanism (lock strategies, deadlock-free baskets, idempotency edges, hot-SKU sharding, chaos, the CAS-contention metric) mapped to the exact test/file that proves it, with the engineering trade-offs spelled out.

---

## The problem

> 500 customers tap "buy" on the last 50 units of a SKU within the same 200 ms. **Exactly 50 succeed. Never 51. Never a negative balance.**

A naïve `read → check → write` has a race: two requests both read "1 left" and both write. This engine makes that impossible three different ways and measures the trade-offs.

---

## The guarantee, proven

`test/concurrency.test.ts` fires **500 concurrent buyers at 50 units** for every strategy and asserts the invariants that must always hold:

```
winners ≤ stock                   // never oversell
available = stock − winners ≥ 0   // conservation; DB CHECK is the backstop
reserved = winners                // ledger matches reality
held_orders = winners             // exactly one order per winner
```

`npm test` runs the whole proof against a real Postgres — **18 tests across 7 files** (all passing):

```
✓ test/concurrency.test.ts  (6)  never oversells / sells every unit, ×3 strategies
✓ test/idempotency.test.ts  (5)  same key ×100 concurrent → ONE reservation; key-reuse refused
✓ test/basket.test.ts       (2)  100 opposite-order baskets, 0 deadlocks
✓ test/sharded.test.ts      (2)  aggregate no-oversell across shards
✓ test/metrics.test.ts      (1)  CAS contention counter moves under lost races
✓ test/chaos.test.ts        (1)  fails closed under ~100 killed transactions
✓ test/lifecycle.test.ts    (1)  expired holds return stock; confirmed ones don't
18 passed
```

Those run the domain in-process. `npm run test:e2e` runs the same guarantees **through
the HTTP API against a live server** — 66 tests that assert the response *and* the
resulting database row, including the no-oversell herd for all three strategies, the
idempotency edges, sweeper-vs-basket lock ordering, and chaos against the running
process. `npm run test:ui` adds Playwright checks on the landing page. See
[Testing](#testing).

`available INTEGER NOT NULL CHECK (available >= 0)` is the last line of defense: even a buggy strategy aborts the transaction instead of overselling.

---

## The three strategies (and when each wins)

| Strategy | How | Trade-off |
|---|---|---|
| **atomic** *(default)* | one `UPDATE … SET available = available − qty WHERE available >= qty` — the `WHERE` is the guard | No app-side read, no lock window. Best general default. |
| **pessimistic** | `SELECT … FOR UPDATE`, then `UPDATE` | Dead simple to reason about; serializes the hot row. |
| **optimistic** | read `version`, compare-and-swap `WHERE version = ?`, retry on miss | No lock held across the read; retry-heavy under contention. |

### Benchmark (measured, not guessed)

`npm run bench 2000 3` (= `tsx src/bench.ts 2000 3`) — **2000 buyers all contending on one hot row** through the full `reserve()` path (transaction + idempotency check + order insert), median of 3 rounds after a warmup. A representative run on one machine (Apple Silicon, local Postgres 16, pool=32):

| strategy | throughput (res/s) | latency (ms) | avg CAS attempts/win |
|---|---|---|---|
| atomic | ~3,600 | ~550 | 1.00 |
| pessimistic | ~3,650 | ~545 | 1.00 |
| optimistic | ~2,800 | ~720 | **2.01** |

**Reading the result:** absolute numbers are hardware- and load-dependent — what's reproducible is the *shape*. When every request hammers the *same* row, pessimistic and atomic serialize efficiently and stay close; optimistic trails because it averages ~2 CAS attempts per win (it retries the lost races, confirmed by the `avg CAS attempts/win` column). Optimistic's advantage shows up when contention is *spread across many rows* — the inverse workload. *(Single-machine local benchmark — run the command above on your hardware to get your own numbers; expect the ordering to hold, not the exact figures.)*

---

## Scaling a hot SKU (sharded stock)

A single inventory row is a single lock — the ceiling on a viral SKU. The fix is to **split that SKU's stock across N shard rows**; a reservation hits a random shard (falling back through the rest), so concurrent buyers contend on N locks instead of one. Same total demand, spread out — a representative `npm run bench:sharded 2000 3` run on the same machine as above:

| shards | throughput (res/s) | vs 1 shard |
|---|---|---|
| 1 | ~13,700 | 1.00× |
| 4 | ~28,000 | ~2.0× |
| 16 | ~46,000 | ~3.3× |
| 64 | ~46,000 | ~3.3× (plateau — pool/CPU bound) |

> **What these numbers are (and aren't):** this table measures the bare sharded decrement (`reserveSharded` — a single autocommit `UPDATE`), so its absolute throughput is **not comparable** to the strategy table above, which times the full `reserve()` transaction (idempotency check + order insert). Different operations, measured separately on purpose. The claim here is the **relative curve** — splitting one hot row across shards lifts throughput ~3× before it plateaus — not the absolute res/s.

Aggregate correctness is unchanged (`test/sharded.test.ts`): total stock = sum of shards, fallback ensures every unit still sells, and no shard can go negative. Diminishing returns past ~16 shards on this machine, where it goes pool/CPU-bound — the honest shape of the curve. (`npm run bench:sharded`; `src/domain/sharded.ts`.)

## Idempotency (money-movement discipline)

Order placement accepts an `Idempotency-Key`. The `orders.idempotency_key` UNIQUE constraint makes a retried/duplicated request collide instead of reserving twice. The whole thing is one transaction, so a key that loses the race **rolls back its decrement** — net effect: exactly one reservation per key (verified with 100 concurrent identical requests).

Two edges separate a correct idempotency layer from a toy one, and both are enforced:

- **The key is bound to the request, not just stored.** Each order records a hash of what was asked for (`orders.request_fingerprint`). Presenting the same key with a *different* SKU or quantity is refused with `IDEMPOTENCY_KEY_REUSED` (**409**) instead of replaying the original order — otherwise a client bug would be told it holds stock of a SKU it never reserved. The strategy field is excluded from the hash: it picks the locking mechanism, not the business intent.
- **A perishable result isn't replayed.** A hold that already hit its TTL and returned its stock is `RELEASED`; replaying its key fails closed with `RESERVATION_EXPIRED` (**410 Gone**) rather than reporting a live reservation for stock that's gone.

## Multi-item baskets (deadlock-safe)

Real carts reserve several SKUs at once, atomically. The trap: if cart A reserves `[milk, eggs]` while cart B reserves `[eggs, milk]` concurrently, naive per-item locking **deadlocks** (A holds milk waiting eggs; B holds eggs waiting milk — Postgres aborts one). `reserveBasket` prevents it by acquiring rows in a single **global order (sorted by SKU)**, so every concurrent basket grabs shared SKUs in the same sequence and no lock cycle can form. All-or-nothing: any out-of-stock line rolls the whole basket back.

Proven in `test/basket.test.ts`: **100 concurrent baskets locking the same two SKUs in opposite order complete with zero deadlocks** and a consistent ledger.

## Reservation lifecycle

```
HOLD (TTL 2m) ──confirm──▶ CONFIRMED
   │
   └──expire──▶ RELEASED  (stock returned by the sweeper)
```
A background sweeper (`FOR UPDATE SKIP LOCKED`) returns abandoned holds to stock. It
releases many SKUs in one transaction, so it obeys the **same global lock order as
baskets** (`ORDER BY sku`) — without that, a sweep overlapping live cart traffic
deadlocks and takes a customer's checkout down with it.

## Resilience — fails closed under chaos

`test/chaos.test.ts` runs a stampede of 400 buyers while a concurrent killer issues `pg_terminate_backend` on their connections, **violently aborting ~100 transactions mid-flight**. The guarantee holds anyway: killed transactions roll back, so they leave no phantom decrements — **exactly the available stock sells, `available` never goes negative, and the ledger stays consistent** every run. The pool swallows backend-teardown signals (failover/kill) so a dropped connection can never crash the process.

## Observability
`/metrics` exposes `qc_reservations_total{strategy,result}`, `qc_reservation_duration_seconds`, and `qc_optimistic_cas_attempts` for Prometheus/Grafana.

---

## Run it

```bash
# 1. Postgres (local or docker compose up -d)
createdb holdfast
export DATABASE_URL=postgresql://localhost:5432/holdfast

npm install
npm run migrate
npm test            # the proof — 14 tests, needs Postgres
npm run bench 2000 3          # strategy benchmark (full reserve path)
npm run bench:sharded 2000 3  # sharded hot-SKU benchmark (relative curve)

npm run seed && npm start     # HTTP server on :3000
curl -XPOST localhost:3000/reserve -H 'idempotency-key: a1' \
  -H 'content-type: application/json' -d '{"sku":"MILK-1L","qty":2}'
```

## API
| Method | Path | |
|---|---|---|
| POST | `/reserve` | `{sku, qty, strategy?}` + optional `Idempotency-Key` header → 201/200/400/404/409/410 |
| POST | `/reserve-basket` | `{items:[{sku,qty}], strategy?}` — atomic, deadlock-safe multi-SKU |
| POST | `/orders/:id/confirm` | HELD → CONFIRMED |
| GET | `/inventory/:sku` | available / reserved / version |
| GET | `/metrics` | Prometheus |
| GET | `/healthz` | liveness |

`/reserve` status codes: **201** reserved · **200** idempotent replay · **400** invalid body ·
**404** unknown SKU · **409** `INSUFFICIENT_STOCK` or `IDEMPOTENCY_KEY_REUSED` ·
**410** `RESERVATION_EXPIRED` · **503** `RETRY_EXHAUSTED`. Failures carry a machine-readable
`reason`, so clients discriminate on the body, not the status alone.

## Testing

Three suites, each proving something the others can't:

```bash
npm test          # 18 in-process tests — the concurrency proofs against real Postgres
npm run test:e2e  # 66 end-to-end tests — real HTTP to a live server, asserting DB state
npm run test:ui   # 9 Playwright checks on the landing page (render, links, 1440 + 390)
```

`test:e2e` boots the server itself on port 3201 and talks to it over the network, so it
covers what in-process tests skip: status-code mapping, JSON/validation, pool behaviour
under HTTP concurrency, and the background sweeper on its real timer. It runs against a
throwaway database (`E2E_DATABASE_URL`, default `postgresql://localhost:5432/holdfast_e2e`)
and **refuses to start** against anything that isn't local or explicitly named as a test
database — the suite rewrites inventory, so it must never be pointed at real data. Before
any assertion it places a canary reservation over HTTP and requires the row count in that
database to move, so a stale server bound elsewhere fails the run instead of silently
passing it.

```bash
createdb holdfast_e2e && E2E_DATABASE_URL=postgresql://localhost:5432/holdfast_e2e npm run test:e2e
```

---

## Deliberately out of scope (honesty)
Payments (see my `stripe-payments-demo` / `razorpay-patterns-demo`), delivery routing, real auth, and a UI. This is the reservation *core*, kept sharp.

## Schema & migrations
Schema is **model-driven**: defined as code in [`src/db/schema.ts`](src/db/schema.ts) and migrations are **generated** from it via Drizzle (`npm run db:generate`) — no hand-written DDL. Ordinary reads go through Drizzle's type-safe query builder. The reservation hot path deliberately drops to **raw SQL** (`src/domain/strategies.ts`) because the whole value is in the explicit `FOR UPDATE` / conditional-update / version-CAS locking — which an ORM's query builder would hide and whose interactive transactions add overhead under heavy contention. ORM for productivity, raw SQL where it counts.

## Stack
TypeScript (strict) · Postgres 16 · **Drizzle** (schema-as-code + generated migrations + typed reads) · raw SQL via `node-postgres` on the lock path · Fastify · Zod · prom-client · Vitest.

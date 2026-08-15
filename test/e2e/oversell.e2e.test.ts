import { describe, it, expect, afterAll } from "vitest";
import {
  pool,
  reserve,
  resetSku,
  inventoryOf,
  ordersOf,
  type ReserveOk,
  type ReserveResponse,
} from "./support/client";

afterAll(async () => {
  await pool.end();
});

const STRATEGIES = ["atomic", "pessimistic", "optimistic"] as const;

/**
 * THE claim, exercised the way a customer hits it: N real HTTP requests in
 * flight at once against a shelf of STOCK units.
 *
 * The repo already proves this in-process (`test/concurrency.test.ts`). This
 * version adds the layers that in-process tests skip — Fastify, JSON parsing,
 * the connection pool under HTTP keep-alive, status-code mapping — because an
 * interviewer pokes the API, not the function.
 */
describe.each(STRATEGIES)("no oversell under real HTTP concurrency [%s]", (strategy) => {
  it("exactly STOCK requests get 201; the rest fail cleanly; stock never goes negative", async () => {
    const sku = `E2E-HERD-${strategy.toUpperCase()}`;
    const STOCK = 40;
    const BUYERS = 200;
    await resetSku(sku, STOCK);

    const responses = await Promise.all(
      Array.from({ length: BUYERS }, () => reserve({ sku, qty: 1, strategy })),
    );

    const created = responses.filter((r) => r.status === 201);
    const conflicted = responses.filter((r) => r.status === 409);
    const serverErrors = responses.filter((r) => r.status >= 500);

    // 1. Nobody oversold, and the losers lost *cleanly* — a 409 with a reason,
    //    not a 500 and not a hang.
    expect(serverErrors, `got ${serverErrors.length} 5xx responses`).toHaveLength(0);
    expect(created).toHaveLength(STOCK);
    expect(conflicted).toHaveLength(BUYERS - STOCK);
    for (const r of conflicted) {
      expect(r.body).toEqual({ ok: false, reason: "INSUFFICIENT_STOCK" });
    }

    // 2. Every success reported a non-negative remaining, and the winners'
    //    reported remainders are exactly the sequence STOCK-1 … 0 — i.e. the
    //    decrements were serialized, with no two winners handed the same count.
    const remainders = created
      .map((r) => (r.body as ReserveOk).remaining)
      .sort((a, b) => a - b);
    expect(remainders).toEqual(Array.from({ length: STOCK }, (_, i) => i));

    // 3. The ledger in the database agrees with the responses.
    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(0);
    expect(inv.reserved).toBe(STOCK);

    const held = await ordersOf(sku, "HELD");
    expect(held).toHaveLength(STOCK);

    // 4. Distinct order ids — one order per winner, no id reuse.
    const ids = new Set(created.map((r) => (r.body as ReserveOk).orderId));
    expect(ids.size).toBe(STOCK);
  });
});

describe("no oversell with mixed quantities", () => {
  it("a herd asking for varying qty never drives available below zero", async () => {
    const sku = "E2E-HERD-MIXED";
    const STOCK = 60;
    await resetSku(sku, STOCK);

    // Quantities 1..4, so the shelf can't be divided evenly — the last few
    // units are contended by requests that don't all fit.
    const responses = await Promise.all(
      Array.from({ length: 120 }, (_, i) => reserve({ sku, qty: (i % 4) + 1 })),
    );

    expect(responses.filter((r) => r.status >= 500)).toHaveLength(0);
    // Losers must lose cleanly: the only non-201 outcome here is out-of-stock.
    for (const r of responses.filter((r) => r.status !== 201)) {
      expect(r.status).toBe(409);
    }

    const held = await ordersOf(sku, "HELD");
    const reservedUnits = held.reduce((sum, o) => sum + o.qty, 0);

    const inv = await inventoryOf(sku);
    expect(inv.available).toBeGreaterThanOrEqual(0);
    expect(inv.reserved).toBe(reservedUnits);
    // Conservation: nothing appeared or vanished.
    expect(inv.available + inv.reserved).toBe(STOCK);
  });
});

describe("concurrent traffic across strategies on one row", () => {
  it("mixing all three strategies on the same SKU still never oversells", async () => {
    const sku = "E2E-HERD-MIXED-STRATEGY";
    const STOCK = 30;
    await resetSku(sku, STOCK);

    const responses: ReserveResponse[] = [];
    const raw = await Promise.all(
      Array.from({ length: 150 }, (_, i) =>
        reserve({ sku, qty: 1, strategy: STRATEGIES[i % STRATEGIES.length] }),
      ),
    );
    for (const r of raw) responses.push(r.body as ReserveResponse);

    expect(raw.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(raw.filter((r) => r.status === 201)).toHaveLength(STOCK);

    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(0);
    expect(inv.reserved).toBe(STOCK);
    expect(await ordersOf(sku, "HELD")).toHaveLength(STOCK);
  });
});

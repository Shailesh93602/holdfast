import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createPool } from "../src/infra/db";
import { migrate } from "../src/infra/migrate";
import { reserve } from "../src/domain/reservation";
import { sweepExpired } from "../src/domain/lifecycle";
import { resetSku, inventoryOf, heldOrderCount } from "./helpers";

const pool = createPool({ max: 32 });

beforeAll(async () => {
  await migrate();
});
afterAll(async () => {
  await pool.end();
});

describe("idempotent placement", () => {
  it("a key retried sequentially reserves exactly once", async () => {
    const sku = "IDEMPO-SEQ";
    await resetSku(pool, sku, 10);

    const first = await reserve(pool, { sku, qty: 1, idempotencyKey: "k1" });
    const second = await reserve(pool, { sku, qty: 1, idempotencyKey: "k1" });

    expect(first.ok && !first.deduped).toBe(true);
    expect(second.ok && second.deduped).toBe(true);
    if (first.ok && second.ok) expect(second.orderId).toBe(first.orderId);

    expect((await inventoryOf(pool, sku)).available).toBe(9); // decremented once
    expect(await heldOrderCount(pool, sku)).toBe(1);
  });

  it("the same key fired 100x CONCURRENTLY still reserves exactly once", async () => {
    const sku = "IDEMPO-RACE";
    await resetSku(pool, sku, 10);

    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        reserve(pool, { sku, qty: 1, idempotencyKey: "same-key" }),
      ),
    );

    // Every call "succeeds" (returns the order), but only one actually reserved.
    expect(results.every((r) => r.ok)).toBe(true);
    const orderIds = new Set(results.map((r) => (r.ok ? r.orderId : "x")));
    expect(orderIds.size).toBe(1); // all point at the same order

    expect((await inventoryOf(pool, sku)).available).toBe(9); // decremented ONCE
    expect(await heldOrderCount(pool, sku)).toBe(1);
  });

  it("a key whose hold already expired is NOT replayed as a live reservation", async () => {
    const sku = "IDEMPO-EXPIRED";
    await resetSku(pool, sku, 5);

    // 1. Reserve with a key → HELD order, stock decremented 5 → 4.
    const first = await reserve(pool, { sku, qty: 1, idempotencyKey: "expk" });
    expect(first.ok && !first.deduped).toBe(true);
    expect((await inventoryOf(pool, sku)).available).toBe(4);

    // 2. Force the hold past its TTL and let the sweeper release it: the unit
    //    returns to the pool (4 → 5) and the order becomes RELEASED. (The sweep
    //    is global and may drain stale holds from other suites too, so assert on
    //    THIS sku's ledger, not the global sweep count.)
    if (first.ok) {
      await pool.query(
        `UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1`,
        [first.orderId],
      );
    }
    await sweepExpired(pool);
    const afterSweep = await inventoryOf(pool, sku);
    expect(afterSweep.available).toBe(5); // stock came back
    expect(afterSweep.reserved).toBe(0);

    // 3. Replay the SAME key. The prior reservation no longer holds any stock,
    //    so it must NOT be returned as a live, deduped reservation. Before the
    //    fix this returned { ok:true, deduped:true } pointing at the dead order
    //    — telling the caller they hold stock they don't. Now it fails closed.
    const replay = await reserve(pool, { sku, qty: 1, idempotencyKey: "expk" });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe("RESERVATION_EXPIRED");

    // 4. Ledger stays clean: the replay reserved nothing, no new HELD order,
    //    nothing oversold.
    const inv = await inventoryOf(pool, sku);
    expect(inv.available).toBe(5);
    expect(inv.reserved).toBe(0);
    expect(await heldOrderCount(pool, sku)).toBe(0);
  });
});

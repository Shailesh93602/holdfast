import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import {
  pool,
  reserve,
  resetSku,
  inventoryOf,
  ordersOf,
  heldCount,
  expireOrder,
  waitFor,
  type ReserveOk,
} from "./support/client";

afterAll(async () => {
  await pool.end();
});

const key = () => `e2e-${randomUUID()}`;

describe("Idempotency-Key — replay semantics over HTTP", () => {
  it("the same key twice reserves once: 201 then a 200 replay of the same order", async () => {
    const sku = "E2E-IDEM-REPLAY";
    await resetSku(sku, 10);
    const k = key();

    const first = await reserve({ sku, qty: 2 }, k);
    const second = await reserve({ sku, qty: 2 }, k);

    expect(first.status).toBe(201);
    expect((first.body as ReserveOk).deduped).toBe(false);

    expect(second.status).toBe(200);
    expect((second.body as ReserveOk).deduped).toBe(true);
    expect((second.body as ReserveOk).orderId).toBe((first.body as ReserveOk).orderId);

    // Reserved once, not twice — the whole point.
    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(8);
    expect(inv.reserved).toBe(2);
    expect(await ordersOf(sku)).toHaveLength(1);
  });

  it("the same key fired 50x concurrently still reserves exactly once", async () => {
    const sku = "E2E-IDEM-RACE";
    await resetSku(sku, 20);
    const k = key();

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => reserve({ sku, qty: 1 }, k)),
    );

    expect(responses.filter((r) => r.status >= 500)).toHaveLength(0);
    // Exactly one caller created the reservation; everyone else replayed it.
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);

    const ids = new Set(responses.map((r) => (r.body as ReserveOk).orderId));
    expect(ids.size).toBe(1);

    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(19); // decremented ONCE despite 50 requests
    expect(inv.reserved).toBe(1);
    expect(await ordersOf(sku)).toHaveLength(1);
  });

  it("different keys reserve independently", async () => {
    const sku = "E2E-IDEM-DISTINCT";
    await resetSku(sku, 10);

    const a = await reserve({ sku, qty: 1 }, key());
    const b = await reserve({ sku, qty: 1 }, key());

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((a.body as ReserveOk).orderId).not.toBe((b.body as ReserveOk).orderId);
    expect((await inventoryOf(sku)).available).toBe(8);
  });

  it("a reservation without a key is never deduplicated", async () => {
    const sku = "E2E-IDEM-NOKEY";
    await resetSku(sku, 10);

    await reserve({ sku, qty: 1 });
    await reserve({ sku, qty: 1 });

    expect((await inventoryOf(sku)).available).toBe(8);
    expect(await ordersOf(sku)).toHaveLength(2);
  });
});

/**
 * The reuse case: a key is a promise that "this exact request happens once".
 * Replaying it for a DIFFERENT request must not hand back the first order — the
 * caller would believe they hold stock of a SKU they never reserved.
 */
describe("Idempotency-Key — reuse with a different payload must not replay", () => {
  it("same key, different SKU → refused, and neither ledger moves", async () => {
    const skuA = "E2E-IDEM-FP-A";
    const skuB = "E2E-IDEM-FP-B";
    await resetSku(skuA, 10);
    await resetSku(skuB, 10);
    const k = key();

    const first = await reserve({ sku: skuA, qty: 1 }, k);
    expect(first.status).toBe(201);

    const reused = await reserve({ sku: skuB, qty: 1 }, k);

    // It must NOT be a success pointing at skuA's order.
    expect(reused.status).toBe(409);
    expect(reused.body).toMatchObject({ ok: false, reason: "IDEMPOTENCY_KEY_REUSED" });

    // skuB was never reserved…
    const invB = await inventoryOf(skuB);
    expect(invB.available).toBe(10);
    expect(invB.reserved).toBe(0);
    expect(await ordersOf(skuB)).toHaveLength(0);
    // …and skuA's original hold is untouched.
    const invA = await inventoryOf(skuA);
    expect(invA.available).toBe(9);
    expect(await heldCount(skuA)).toBe(1);
  });

  it("same key, different qty → refused", async () => {
    const sku = "E2E-IDEM-FP-QTY";
    await resetSku(sku, 10);
    const k = key();

    const first = await reserve({ sku, qty: 2 }, k);
    expect(first.status).toBe(201);

    const reused = await reserve({ sku, qty: 5 }, k);

    expect(reused.status).toBe(409);
    expect(reused.body).toMatchObject({ ok: false, reason: "IDEMPOTENCY_KEY_REUSED" });
    // Only the original 2 units are held.
    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(8);
    expect(inv.reserved).toBe(2);
    expect(await ordersOf(sku)).toHaveLength(1);
  });

  it("same key, same payload, different strategy still replays (strategy is not part of the intent)", async () => {
    const sku = "E2E-IDEM-FP-STRAT";
    await resetSku(sku, 10);
    const k = key();

    const first = await reserve({ sku, qty: 1, strategy: "atomic" }, k);
    const replay = await reserve({ sku, qty: 1, strategy: "pessimistic" }, k);

    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect((replay.body as ReserveOk).orderId).toBe((first.body as ReserveOk).orderId);
    expect((await inventoryOf(sku)).available).toBe(9);
  });
});

describe("Idempotency-Key — an expired hold is not replayed as live stock", () => {
  it("a released hold's key fails closed with 410 instead of claiming a live reservation", async () => {
    const sku = "E2E-IDEM-EXPIRED";
    await resetSku(sku, 5);
    const k = key();

    const first = await reserve({ sku, qty: 1 }, k);
    expect(first.status).toBe(201);
    expect((await inventoryOf(sku)).available).toBe(4);

    // Push the hold past its TTL and let the running server's sweeper reclaim it.
    await expireOrder((first.body as ReserveOk).orderId);
    const reclaimed = await waitFor(async () => (await inventoryOf(sku)).available === 5);
    expect(reclaimed, "background sweeper never returned the expired hold").toBe(true);

    const replay = await reserve({ sku, qty: 1 }, k);

    expect(replay.status).toBe(410);
    expect(replay.body).toMatchObject({ ok: false, reason: "RESERVATION_EXPIRED" });

    // Nothing was reserved by the replay.
    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(5);
    expect(inv.reserved).toBe(0);
    expect(await heldCount(sku)).toBe(0);
  });
});

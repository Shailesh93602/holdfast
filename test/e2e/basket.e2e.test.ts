import { describe, it, expect, afterAll } from "vitest";
import { api, pool, resetSku, inventoryOf, ordersOf } from "./support/client";

afterAll(async () => {
  await pool.end();
});

interface BasketOk {
  ok: true;
  basketId: string;
  orderIds: string[];
}
interface BasketErr {
  ok: false;
  reason: string;
  failedSku: string;
}

function basket(items: Array<{ sku: string; qty: number }>, strategy?: string) {
  return api<BasketOk | BasketErr>("/reserve-basket", {
    method: "POST",
    json: strategy ? { items, strategy } : { items },
  });
}

describe("POST /reserve-basket", () => {
  it("reserves every line atomically and links them under one basket id", async () => {
    await resetSku("E2E-BK-MILK", 10);
    await resetSku("E2E-BK-EGGS", 10);

    const res = await basket([
      { sku: "E2E-BK-MILK", qty: 2 },
      { sku: "E2E-BK-EGGS", qty: 3 },
    ]);

    expect(res.status).toBe(201);
    const body = res.body as BasketOk;
    expect(body.ok).toBe(true);
    expect(body.orderIds).toHaveLength(2);

    expect((await inventoryOf("E2E-BK-MILK")).available).toBe(8);
    expect((await inventoryOf("E2E-BK-EGGS")).available).toBe(7);

    // Both line orders share the basket id.
    const rows = await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM orders WHERE basket_id = $1 AND status = 'HELD'`,
      [body.basketId],
    );
    expect(rows.rows[0]!.c).toBe(2);
  });

  it("is all-or-nothing: one unavailable line rolls the whole basket back", async () => {
    await resetSku("E2E-BK-OK", 10);
    await resetSku("E2E-BK-SHORT", 1);

    const res = await basket([
      { sku: "E2E-BK-OK", qty: 5 },
      { sku: "E2E-BK-SHORT", qty: 9 },
    ]);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      ok: false,
      reason: "INSUFFICIENT_STOCK",
      failedSku: "E2E-BK-SHORT",
    });

    // The available line must NOT have been left decremented.
    expect((await inventoryOf("E2E-BK-OK")).available).toBe(10);
    expect((await inventoryOf("E2E-BK-OK")).reserved).toBe(0);
    expect(await ordersOf("E2E-BK-OK")).toHaveLength(0);
    expect(await ordersOf("E2E-BK-SHORT")).toHaveLength(0);
  });

  it("merges duplicate SKUs into one line instead of double-counting", async () => {
    await resetSku("E2E-BK-DUP", 10);

    const res = await basket([
      { sku: "E2E-BK-DUP", qty: 2 },
      { sku: "E2E-BK-DUP", qty: 3 },
    ]);

    expect(res.status).toBe(201);
    expect((await inventoryOf("E2E-BK-DUP")).available).toBe(5);
    const orders = await ordersOf("E2E-BK-DUP");
    expect(orders).toHaveLength(1);
    expect(orders[0]!.qty).toBe(5);
  });

  it("404s a basket containing an unknown SKU, reserving nothing", async () => {
    await resetSku("E2E-BK-REAL", 10);

    const res = await basket([
      { sku: "E2E-BK-REAL", qty: 1 },
      { sku: "E2E-BK-GHOST", qty: 1 },
    ]);

    expect(res.status).toBe(404);
    expect((await inventoryOf("E2E-BK-REAL")).available).toBe(10);
  });

  it.each([
    { name: "empty items", json: { items: [] } },
    { name: "missing items", json: {} },
    { name: "qty zero on a line", json: { items: [{ sku: "E2E-BK-REAL", qty: 0 }] } },
    { name: "negative qty on a line", json: { items: [{ sku: "E2E-BK-REAL", qty: -1 }] } },
    { name: "line without a sku", json: { items: [{ qty: 1 }] } },
  ])("rejects $name with a 400", async ({ json }) => {
    const res = await api("/reserve-basket", { method: "POST", json });
    expect(res.status).toBe(400);
  });

  /**
   * The deadlock claim, over HTTP. Two carts want the same two SKUs in opposite
   * order — the textbook lock cycle. `reserveBasket` sorts by SKU so every
   * transaction takes the rows in the same sequence and no cycle can form.
   */
  it("carts locking the same SKUs in OPPOSITE order do not deadlock", async () => {
    await resetSku("E2E-BK-D1", 5_000);
    await resetSku("E2E-BK-D2", 5_000);

    const CARTS = 60;
    const responses = await Promise.all(
      Array.from({ length: CARTS }, (_, i) =>
        basket(
          i % 2 === 0
            ? [
                { sku: "E2E-BK-D1", qty: 1 },
                { sku: "E2E-BK-D2", qty: 1 },
              ]
            : [
                { sku: "E2E-BK-D2", qty: 1 },
                { sku: "E2E-BK-D1", qty: 1 },
              ],
        ),
      ),
    );

    // A Postgres deadlock surfaces as an unhandled 500 here.
    const failures = responses.filter((r) => r.status !== 201);
    expect(
      failures.map((f) => `${f.status} ${f.text}`),
      "a deadlock or error escaped to the client",
    ).toEqual([]);

    // Every cart reserved exactly one of each.
    expect((await inventoryOf("E2E-BK-D1")).reserved).toBe(CARTS);
    expect((await inventoryOf("E2E-BK-D2")).reserved).toBe(CARTS);
  });
});

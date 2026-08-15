import { describe, it, expect, afterAll } from "vitest";
import {
  api,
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
import { sweepExpired } from "../../src/domain/lifecycle";

afterAll(async () => {
  await pool.end();
});

describe("reservation lifecycle over HTTP", () => {
  it("confirming a hold keeps the stock off the shelf", async () => {
    const sku = "E2E-LIFE-CONFIRM";
    await resetSku(sku, 5);

    const res = await reserve({ sku, qty: 2 });
    const orderId = (res.body as ReserveOk).orderId;

    const confirmed = await api<{ ok: boolean }>(`/orders/${orderId}/confirm`, {
      method: "POST",
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toEqual({ ok: true });

    const rows = await pool.query<{ status: string }>(
      `SELECT status FROM orders WHERE id = $1`,
      [orderId],
    );
    expect(rows.rows[0]!.status).toBe("CONFIRMED");

    // A confirmed order is sold — the units stay reserved, not returned.
    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(3);
    expect(inv.reserved).toBe(2);
  });

  it("confirming the same order twice is refused the second time", async () => {
    const sku = "E2E-LIFE-DOUBLE-CONFIRM";
    await resetSku(sku, 5);
    const res = await reserve({ sku, qty: 1 });
    const orderId = (res.body as ReserveOk).orderId;

    expect((await api(`/orders/${orderId}/confirm`, { method: "POST" })).status).toBe(200);
    const second = await api(`/orders/${orderId}/confirm`, { method: "POST" });
    expect(second.status).toBe(409);
  });

  it("confirming an unknown order id is a 409, not a 500", async () => {
    const res = await api(`/orders/${"00000000-0000-4000-8000-000000000000"}/confirm`, {
      method: "POST",
    });
    expect(res.status).toBe(409);
  });

  it("a malformed order id is a client error, not a 500 leaking database internals", async () => {
    const res = await api(`/orders/not-a-uuid/confirm`, { method: "POST" });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    // The Postgres error text ("invalid input syntax for type uuid") must never
    // reach the client — it leaks the storage engine and the column type.
    expect(res.text).not.toMatch(/invalid input syntax|22P02/i);
  });

  it("the background sweeper returns expired holds to the shelf", async () => {
    const sku = "E2E-LIFE-EXPIRY";
    await resetSku(sku, 5);

    const keep = await reserve({ sku, qty: 1 });
    const abandon = await reserve({ sku, qty: 2 });
    expect((await inventoryOf(sku)).available).toBe(2);

    // Confirm one so we can prove the sweeper is selective.
    await api(`/orders/${(keep.body as ReserveOk).orderId}/confirm`, { method: "POST" });

    // Abandon the other: force it past its TTL and let the server's own
    // background sweeper (running on its real timer) reclaim it.
    await expireOrder((abandon.body as ReserveOk).orderId);

    const returned = await waitFor(async () => (await inventoryOf(sku)).available === 4);
    expect(returned, "expired hold was never returned to stock").toBe(true);

    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(4); // the 2 abandoned units came back
    expect(inv.reserved).toBe(1); // the confirmed unit stayed sold
    expect(inv.available + inv.reserved).toBe(5); // conservation

    const rows = await pool.query<{ status: string }>(
      `SELECT status FROM orders WHERE id = $1`,
      [(abandon.body as ReserveOk).orderId],
    );
    expect(rows.rows[0]!.status).toBe("RELEASED");

    // The released stock is genuinely re-sellable.
    const resale = await reserve({ sku, qty: 4 });
    expect(resale.status).toBe(201);
  });

  it("a confirmed hold is never swept, even once its TTL has passed", async () => {
    const sku = "E2E-LIFE-CONFIRMED-SURVIVES";
    await resetSku(sku, 5);

    const res = await reserve({ sku, qty: 2 });
    const orderId = (res.body as ReserveOk).orderId;
    await api(`/orders/${orderId}/confirm`, { method: "POST" });
    await expireOrder(orderId); // past TTL, but CONFIRMED

    await sweepExpired(pool);
    await new Promise((r) => setTimeout(r, 1_500)); // let the server sweep too

    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(3); // NOT returned
    expect(inv.reserved).toBe(2);
    expect(await heldCount(sku)).toBe(0);
  });
});

/**
 * The sweeper touches several inventory rows in one transaction, exactly like a
 * basket does. Baskets take those rows in a fixed global order (sorted by SKU)
 * so no lock cycle can form — the sweeper must obey the SAME discipline, or a
 * sweep running against live cart traffic deadlocks and a real customer's
 * checkout dies with a 500.
 */
describe("sweeper vs. live basket traffic — lock ordering must hold everywhere", () => {
  it("sweeps running against concurrent baskets never deadlock", async () => {
    const skus = ["E2E-SW-A", "E2E-SW-B", "E2E-SW-C", "E2E-SW-D"];
    for (const sku of skus) await resetSku(sku, 100_000);

    // Seed a backlog of already-expired holds, inserted in DESCENDING sku order
    // so an unordered sweep walks the inventory rows opposite to the baskets.
    for (let i = 0; i < 400; i++) {
      const sku = skus[skus.length - 1 - (i % skus.length)]!;
      await pool.query(
        `INSERT INTO orders (sku, qty, status, expires_at)
         VALUES ($1, 1, 'HELD', now() - interval '5 minutes')`,
        [sku],
      );
      await pool.query(
        `UPDATE inventory SET available = available - 1, reserved = reserved + 1 WHERE sku = $1`,
        [sku],
      );
    }

    const cartItems = skus.map((sku) => ({ sku, qty: 1 }));
    const sweepErrors: string[] = [];

    const work: Array<Promise<unknown>> = [];
    // Overlapping sweeps: the server's own timer can re-enter, and a scaled-out
    // deploy runs one sweeper per instance.
    for (let i = 0; i < 3; i++) {
      work.push(
        sweepExpired(pool).catch((err: { code?: string; message: string }) => {
          sweepErrors.push(`${err.code ?? "?"} ${err.message}`);
        }),
      );
    }
    for (let i = 0; i < 40; i++) {
      work.push(
        api("/reserve-basket", { method: "POST", json: { items: cartItems } }),
      );
    }

    const settled = await Promise.all(work);
    const basketResponses = settled.slice(3) as Array<{ status: number; text: string }>;
    const failed = basketResponses.filter((r) => r.status !== 201);

    expect(
      sweepErrors,
      "the expiry sweeper deadlocked against live basket traffic",
    ).toEqual([]);
    expect(
      failed.map((f) => `${f.status} ${f.text}`),
      "a customer's basket failed because the sweeper held locks out of order",
    ).toEqual([]);
  });
});

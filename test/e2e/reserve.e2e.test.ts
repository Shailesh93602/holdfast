import { describe, it, expect, afterAll } from "vitest";
import {
  api,
  pool,
  reserve,
  resetSku,
  inventoryOf,
  ordersOf,
  heldCount,
  type ReserveOk,
} from "./support/client";
import { BASE_URL } from "./support/env";

afterAll(async () => {
  await pool.end();
});

describe("POST /reserve — contract + resulting database state", () => {
  it("creates a HELD order, decrements stock, and returns the documented shape", async () => {
    const sku = "E2E-RESERVE-OK";
    await resetSku(sku, 10);

    const res = await reserve({ sku, qty: 3 });

    expect(res.status).toBe(201);
    const body = res.body as ReserveOk;
    expect(body.ok).toBe(true);
    expect(body.deduped).toBe(false);
    expect(body.remaining).toBe(7);
    expect(body.orderId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    // Database state must agree with what the response claimed.
    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(7);
    expect(inv.reserved).toBe(3);

    const orders = await ordersOf(sku);
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ id: body.orderId, qty: 3, status: "HELD" });

    // The order carries a TTL so the sweeper can reclaim it.
    const ttl = await pool.query<{ expires_at: Date | null }>(
      `SELECT expires_at FROM orders WHERE id = $1`,
      [body.orderId],
    );
    expect(ttl.rows[0]!.expires_at).not.toBeNull();
    expect(ttl.rows[0]!.expires_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it("defaults qty to 1 when omitted", async () => {
    const sku = "E2E-RESERVE-DEFAULT-QTY";
    await resetSku(sku, 5);

    const res = await reserve({ sku });

    expect(res.status).toBe(201);
    expect((res.body as ReserveOk).remaining).toBe(4);
    expect((await inventoryOf(sku)).available).toBe(4);
  });

  it("honours each strategy and leaves an identical ledger", async () => {
    for (const strategy of ["atomic", "pessimistic", "optimistic"] as const) {
      const sku = `E2E-RESERVE-${strategy.toUpperCase()}`;
      await resetSku(sku, 4);

      const res = await reserve({ sku, qty: 2, strategy });

      expect(res.status, strategy).toBe(201);
      const inv = await inventoryOf(sku);
      expect(inv.available, strategy).toBe(2);
      expect(inv.reserved, strategy).toBe(2);
      expect(await heldCount(sku), strategy).toBe(1);
    }
  });

  it("reports the optimistic strategy's CAS attempt count", async () => {
    const sku = "E2E-RESERVE-ATTEMPTS";
    await resetSku(sku, 5);

    const res = await reserve({ sku, qty: 1, strategy: "optimistic" });

    expect(res.status).toBe(201);
    expect((res.body as ReserveOk).attempts).toBeGreaterThanOrEqual(1);
  });

  it("rejects a reservation larger than the shelf without touching stock", async () => {
    const sku = "E2E-RESERVE-TOOBIG";
    await resetSku(sku, 2);

    const res = await reserve({ sku, qty: 3 });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, reason: "INSUFFICIENT_STOCK" });

    const inv = await inventoryOf(sku);
    expect(inv.available).toBe(2); // untouched
    expect(inv.reserved).toBe(0);
    expect(await ordersOf(sku)).toHaveLength(0); // no phantom order
  });
});

describe("POST /reserve — error paths return clean statuses, never a 500", () => {
  const cases: Array<{ name: string; json: unknown; status: number }> = [
    { name: "unknown SKU", json: { sku: "E2E-NO-SUCH-SKU", qty: 1 }, status: 404 },
    { name: "qty of zero", json: { sku: "E2E-ERRORS", qty: 0 }, status: 400 },
    { name: "negative qty", json: { sku: "E2E-ERRORS", qty: -5 }, status: 400 },
    { name: "fractional qty", json: { sku: "E2E-ERRORS", qty: 1.5 }, status: 400 },
    { name: "qty as a string", json: { sku: "E2E-ERRORS", qty: "2" }, status: 400 },
    { name: "empty sku", json: { sku: "", qty: 1 }, status: 400 },
    { name: "missing sku", json: { qty: 1 }, status: 400 },
    { name: "unknown strategy", json: { sku: "E2E-ERRORS", qty: 1, strategy: "wat" }, status: 400 },
    { name: "empty object", json: {}, status: 400 },
    { name: "array instead of object", json: [], status: 400 },
    { name: "null body", json: null, status: 400 },
  ];

  it.each(cases)("$name → $status", async ({ json, status }) => {
    await resetSku("E2E-ERRORS", 5);
    const res = await api("/reserve", { method: "POST", json });
    expect(res.status, `body ${JSON.stringify(json)} → ${res.text}`).toBe(status);
    expect(res.status).toBeLessThan(500);
  });

  it("malformed JSON is a 400, not a crash", async () => {
    const res = await fetch(`${BASE_URL}/reserve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });

  it("a body-less POST is a 400, not a crash", async () => {
    const res = await fetch(`${BASE_URL}/reserve`, { method: "POST" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it("an oversized qty is refused as out-of-stock, not an overflow", async () => {
    const sku = "E2E-RESERVE-HUGE";
    await resetSku(sku, 5);

    const res = await reserve({ sku, qty: 2_000_000_000 });

    expect(res.status).toBe(409);
    expect((await inventoryOf(sku)).available).toBe(5);
  });

  it("never leaks a database error message to the client", async () => {
    const probes = [
      { sku: "E2E-ERRORS'; DROP TABLE orders; --", qty: 1 },
      { sku: "E2E-ERRORS", qty: 1, strategy: "'; --" },
    ];
    for (const json of probes) {
      const res = await api("/reserve", { method: "POST", json });
      expect(res.status).toBeLessThan(500);
      expect(res.text.toLowerCase()).not.toMatch(/syntax error|pg_|relation .* does not exist/);
    }
    // The table is still there.
    const still = await pool.query(`SELECT count(*) FROM orders`);
    expect(still.rowCount).toBe(1);
  });
});

describe("GET /inventory/:sku", () => {
  it("returns the live ledger for a known SKU", async () => {
    const sku = "E2E-INVENTORY-READ";
    await resetSku(sku, 8);
    await reserve({ sku, qty: 3 });

    const res = await api<{ sku: string; available: number; reserved: number; version: number }>(
      `/inventory/${sku}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.sku).toBe(sku);
    expect(res.body.available).toBe(5);
    expect(res.body.reserved).toBe(3);
    expect(res.body.version).toBeGreaterThan(0);
  });

  it("404s an unknown SKU", async () => {
    const res = await api(`/inventory/E2E-DEFINITELY-NOT-A-SKU`);
    expect(res.status).toBe(404);
  });
});

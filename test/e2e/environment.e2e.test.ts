import { describe, it, expect, afterAll } from "vitest";
import { api, pool, reserve, resetSku, inventoryOf } from "./support/client";
import { E2E_DATABASE_URL, describeDatabase } from "./support/env";

afterAll(async () => {
  await pool.end();
});

/**
 * Guard rail. Everything else in this suite asserts "the HTTP call changed the
 * database" — which only means something if the server under test is bound to
 * the database these tests read. Prove it here, visibly, rather than assuming.
 */
describe("environment", () => {
  it("the server answering the pinned port is a live Holdfast instance", async () => {
    const health = await api<{ ok: boolean }>("/healthz");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true });
  });

  it("writes made over HTTP land in the database this suite inspects", async () => {
    const sku = "E2E-ENV-PROOF";
    await resetSku(sku, 3);

    const before = await inventoryOf(sku);
    expect(before.available).toBe(3);

    const res = await reserve({ sku, qty: 2 });
    expect(res.status).toBe(201);

    // The row-count / stock delta is the proof: only a server connected to THIS
    // database could have produced it.
    const after = await inventoryOf(sku);
    expect(after.available).toBe(1);
    expect(after.reserved).toBe(2);

    const orders = await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM orders WHERE sku = $1 AND status = 'HELD'`,
      [sku],
    );
    expect(orders.rows[0]!.c).toBe(1);
  });

  it("is pointed at a throwaway database, not a real one", () => {
    // Documents which database the run touched, and fails loudly if someone
    // repoints the suite at the dev/prod database by editing env defaults.
    const target = describeDatabase(E2E_DATABASE_URL);
    expect(target).not.toMatch(/\/holdfast$/);
    expect(new URL(E2E_DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1|::1)?$/);
  });
});

import { describe, it, expect, afterAll } from "vitest";
import { Pool } from "pg";
import {
  api,
  pool,
  reserve,
  resetSku,
  inventoryOf,
  ordersOf,
} from "./support/client";
import { E2E_DATABASE_URL } from "./support/env";
import {
  setupShardedStock,
  reserveSharded,
  shardedAvailable,
} from "../../src/domain/sharded";

const admin = new Pool({ connectionString: E2E_DATABASE_URL, max: 2 });
admin.on("error", () => {});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

/**
 * Chaos, but against the running server rather than in-process. The point of
 * the HTTP version is the second guarantee: not just "the ledger stays sane"
 * but "the server process survives and keeps serving" — a killed backend must
 * not take the API down.
 */
describe("chaos: violent backend kills against the live server", () => {
  it("fails closed — never oversells, and the server stays up and healthy", async () => {
    const sku = "E2E-CHAOS";
    const STOCK = 40;
    const BUYERS = 240;
    await resetSku(sku, STOCK);

    let terminated = 0;
    let killing = true;
    const killer = (async () => {
      while (killing) {
        try {
          const r = await admin.query(
            `SELECT pg_terminate_backend(pid)
               FROM pg_stat_activity
              WHERE datname = current_database()
                AND pid <> pg_backend_pid()
                AND state = 'active'
                AND query NOT ILIKE '%pg_terminate_backend%'
                AND query NOT ILIKE '%pg_stat_activity%'`,
          );
          terminated += r.rowCount ?? 0;
        } catch {
          /* the killer's own connection raced a kill — ignore */
        }
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    const responses = await Promise.all(
      Array.from({ length: BUYERS }, (_, i) =>
        reserve({ sku, qty: 1 }, `e2e-chaos-${Date.now()}-${i}`),
      ),
    );

    killing = false;
    await killer;

    const created = responses.filter((r) => r.status === 201).length;
    const inv = await inventoryOf(sku);
    const held = (await ordersOf(sku, "HELD")).length;

    // The guarantee: killed transactions roll back, so they leave no phantom
    // decrement. Under-selling is allowed; overselling is not.
    expect(created).toBeLessThanOrEqual(STOCK);
    expect(inv.available).toBeGreaterThanOrEqual(0);
    expect(inv.available).toBe(STOCK - created);
    expect(inv.reserved).toBe(created);
    expect(held).toBe(created);

    // Chaos actually happened.
    expect(terminated).toBeGreaterThan(0);

    // And the process is still alive and serving — a dropped backend must never
    // crash the API.
    const health = await api<{ ok: boolean }>("/healthz");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true });

    // It still takes new business afterwards.
    await resetSku(sku, 5);
    const after = await reserve({ sku, qty: 1 });
    expect(after.status).toBe(201);
  });
});

/**
 * Hot-SKU sharding.
 *
 * Note for readers: sharded stock has NO HTTP surface today — `/reserve` always
 * uses the single-row `inventory` table. These tests therefore drive the domain
 * entrypoint directly against the same live database, which is what the
 * benchmark and the README's sharding claim actually exercise.
 */
describe("sharded hot-SKU stock", () => {
  it("sells every unit across shards and never oversells", async () => {
    const sku = "E2E-SHARDED";
    const TOTAL = 120;
    const SHARDS = 8;
    await setupShardedStock(pool, sku, TOTAL, SHARDS);
    expect(await shardedAvailable(pool, sku)).toBe(TOTAL);

    const BUYERS = 400;
    const results = await Promise.all(
      Array.from({ length: BUYERS }, () => reserveSharded(pool, sku, 1, SHARDS)),
    );

    const winners = results.filter((r) => r.ok).length;
    expect(winners).toBe(TOTAL); // fallback finds stock wherever it lives
    expect(await shardedAvailable(pool, sku)).toBe(0);

    // No individual shard went negative (the CHECK constraint would also abort).
    const rows = await pool.query<{ min: number }>(
      `SELECT min(available)::int AS min FROM inventory_shards WHERE sku = $1`,
      [sku],
    );
    expect(rows.rows[0]!.min).toBeGreaterThanOrEqual(0);
  });

  it("aggregate stock is conserved when demand far exceeds supply", async () => {
    const sku = "E2E-SHARDED-SCARCE";
    const TOTAL = 25;
    const SHARDS = 16;
    await setupShardedStock(pool, sku, TOTAL, SHARDS);

    const results = await Promise.all(
      Array.from({ length: 300 }, () => reserveSharded(pool, sku, 1, SHARDS)),
    );

    const winners = results.filter((r) => r.ok).length;
    expect(winners).toBe(TOTAL);
    expect(results.filter((r) => !r.ok)).toHaveLength(300 - TOTAL);
    expect(await shardedAvailable(pool, sku)).toBe(0);
  });

  it("splits stock evenly across shards", async () => {
    const sku = "E2E-SHARDED-SPLIT";
    await setupShardedStock(pool, sku, 10, 4);

    const rows = await pool.query<{ shard: number; available: number }>(
      `SELECT shard, available FROM inventory_shards WHERE sku = $1 ORDER BY shard`,
      [sku],
    );
    expect(rows.rows.map((r) => r.available)).toEqual([3, 3, 2, 2]);
    expect(await shardedAvailable(pool, sku)).toBe(10);
  });
});

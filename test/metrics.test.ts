import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createPool } from "../src/infra/db";
import { migrate } from "../src/infra/migrate";
import { reserve } from "../src/domain/reservation";
import { registry } from "../src/infra/metrics";
import { resetSku, inventoryOf } from "./helpers";

const pool = createPool({ max: 32 });

beforeAll(async () => {
  await migrate();
});
afterAll(async () => {
  await pool.end();
});

/** Sum the current value of the lock-path contention counter. */
async function casRetries(): Promise<number> {
  const json = await registry.getMetricsAsJSON();
  const m = json.find((x) => x.name === "qc_cas_retries_total");
  return (m?.values ?? []).reduce((acc, v) => acc + v.value, 0);
}

/**
 * Observability on the lock path: lost optimistic CAS races must be COUNTED.
 *
 * Before this change, the only CAS metric (qc_optimistic_cas_attempts) was a
 * histogram recorded at the HTTP layer for *successful* reservations only —
 * so an operator had no counter to alert on as hot-row contention built up.
 * qc_cas_retries_total now fires from inside the strategy on every lost race.
 *
 * The test drives genuine contention (every buyer hits the same hot row with
 * enough stock that all of them win, so we measure contention, not stock-outs)
 * and asserts the counter MOVED — while the no-oversell invariants still hold.
 */
describe("lock-path contention is observable [optimistic]", () => {
  it("qc_cas_retries_total increments on lost CAS races, with no oversell", async () => {
    const sku = "CAS-METRIC";
    const STOCK = 100;
    const BUYERS = 100; // every buyer wins → maximal contention, zero stock-outs
    await resetSku(pool, sku, STOCK);

    const before = await casRetries();

    const results = await Promise.all(
      Array.from({ length: BUYERS }, (_, i) =>
        reserve(pool, {
          sku,
          qty: 1,
          strategy: "optimistic",
          idempotencyKey: `${sku}-${i}`,
        }),
      ),
    );

    const after = await casRetries();
    const winners = results.filter((r) => r.ok).length;
    const inv = await inventoryOf(pool, sku);

    // The metric moved: contention on the hot row is now visible to operators.
    expect(after).toBeGreaterThan(before);

    // Hardening didn't weaken the guarantee: still no oversell, ledger consistent.
    expect(winners).toBe(STOCK);
    expect(inv.available).toBe(0);
    expect(inv.reserved).toBe(STOCK);
  });
});

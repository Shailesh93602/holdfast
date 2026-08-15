import type { Pool } from "pg";
import { createHash } from "node:crypto";
import { decrementFor } from "./strategies";
import type { ReserveRequest, ReserveResult } from "./types";

const HOLD_TTL = "2 minutes";

/**
 * Fingerprint of what the caller actually asked for.
 *
 * An idempotency key is a promise that *this* request happens at most once — it
 * is not a name for "whatever I sent first". Binding the key to a hash of the
 * request lets a replay carrying different parameters be refused instead of
 * silently answered with the original order (which would tell the caller they
 * hold stock of a SKU they never asked for).
 *
 * `strategy` is deliberately excluded: it selects the locking mechanism, not
 * the business intent, so retrying the same reservation with a different
 * strategy is still the same request.
 */
function fingerprintOf(req: ReserveRequest): string {
  return createHash("sha256")
    .update(JSON.stringify({ sku: req.sku, qty: req.qty }))
    .digest("hex");
}

/**
 * Reserve `qty` of `sku`, atomically and idempotently.
 *
 * Everything happens in ONE transaction so the three effects can't tear apart
 * under a crash or a race:
 *   1. idempotency guard (an existing order for the key short-circuits),
 *   2. inventory decrement via the chosen strategy,
 *   3. the HELD order row.
 *
 * If the order insert hits the unique idempotency_key constraint (two identical
 * requests racing), the whole transaction rolls back — including the decrement —
 * and we return the original order. Net effect: exactly one reservation per key.
 */
export async function reserve(
  pool: Pool,
  req: ReserveRequest,
): Promise<ReserveResult> {
  const { sku, qty, idempotencyKey } = req;
  const strategy = req.strategy ?? "atomic";
  const decrement = decrementFor(strategy);
  const fingerprint = idempotencyKey ? fingerprintOf(req) : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (idempotencyKey) {
      const existing = await client.query<PriorOrder>(
        `SELECT id, status, request_fingerprint FROM orders WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        const prior = existing.rows[0]!;
        await client.query("ROLLBACK");
        return replayOutcome(prior, fingerprint);
      }
    }

    const dec = await decrement(client, sku, qty);
    if (!dec.ok) {
      await client.query("ROLLBACK");
      return { ok: false, reason: dec.reason };
    }

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO orders (idempotency_key, request_fingerprint, sku, qty, status, expires_at)
       VALUES ($1, $2, $3, $4, 'HELD', now() + interval '${HOLD_TTL}')
       RETURNING id`,
      [idempotencyKey ?? null, fingerprint, sku, qty],
    );

    await client.query("COMMIT");
    return {
      ok: true,
      orderId: inserted.rows[0]!.id,
      remaining: dec.remaining,
      deduped: false,
      ...(dec.attempts !== undefined ? { attempts: dec.attempts } : {}),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Lost the idempotency-key race: another identical request committed first.
    // The unique constraint fired (23505); return the winner's order.
    if (isUniqueViolation(err) && idempotencyKey) {
      const winner = await pool.query<PriorOrder>(
        `SELECT id, status, request_fingerprint FROM orders WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      if (winner.rowCount && winner.rowCount > 0) {
        // The winner is judged by the same rules as a sequential replay — a key
        // that lost the race to a *different* request is still a reuse, not a
        // successful dedup.
        return replayOutcome(winner.rows[0]!, fingerprint);
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

interface PriorOrder {
  id: string;
  status: string;
  request_fingerprint: string | null;
}

/**
 * Decide what a caller presenting an already-used idempotency key should get.
 *
 * Order matters: a key presented with a different request is a client mistake
 * regardless of what happened to the original order, so that check comes first.
 */
function replayOutcome(
  prior: PriorOrder,
  fingerprint: string | null,
): ReserveResult {
  // Rows written before fingerprints existed carry NULL; they stay replayable
  // rather than breaking on deploy.
  if (
    prior.request_fingerprint !== null &&
    fingerprint !== null &&
    prior.request_fingerprint !== fingerprint
  ) {
    return { ok: false, reason: "IDEMPOTENCY_KEY_REUSED" };
  }
  // A RELEASED order's hold already expired and returned its stock to the pool.
  // Replaying its key must NOT report a live reservation — that would tell the
  // caller they hold stock they don't. Surface it truthfully so the caller
  // places a fresh order (new key) instead of trusting a dead hold.
  // HELD/CONFIRMED orders are still real, so they dedup as before.
  if (prior.status === "RELEASED") {
    return { ok: false, reason: "RESERVATION_EXPIRED" };
  }
  return { ok: true, orderId: prior.id, remaining: -1, deduped: true };
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "23505"
  );
}

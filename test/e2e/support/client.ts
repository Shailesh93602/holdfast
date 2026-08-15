import { Pool } from "pg";
import { E2E_DATABASE_URL, BASE_URL } from "./env";

/**
 * Helpers shared by the E2E specs. Two halves, deliberately independent:
 *   - `api()` talks to the running server over real HTTP,
 *   - `pool` reads the database directly.
 * A test asserts on BOTH, so a response that claims success but wrote nothing
 * (or wrote twice) fails.
 */

export const pool = new Pool({ connectionString: E2E_DATABASE_URL, max: 32 });
// The chaos spec terminates backends on this database; a dropped connection
// must not take the test runner down with an unhandled 'error' event.
pool.on("error", () => {});
pool.on("connect", (client) => client.on("error", () => {}));

export interface ApiResponse<T = unknown> {
  status: number;
  body: T;
  text: string;
  headers: Headers;
}

export async function api<T = unknown>(
  path: string,
  init: RequestInit & { idempotencyKey?: string; json?: unknown } = {},
): Promise<ApiResponse<T>> {
  const { idempotencyKey, json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);

  const res = await fetch(`${BASE_URL}${path}`, {
    ...rest,
    headers,
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });

  const text = await res.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    body = text as unknown as T;
  }
  return { status: res.status, body, text, headers: res.headers };
}

export interface ReserveOk {
  ok: true;
  orderId: string;
  remaining: number;
  deduped: boolean;
  attempts?: number;
}
export interface ReserveErr {
  ok: false;
  reason: string;
}
export type ReserveResponse = ReserveOk | ReserveErr;

export function reserve(
  json: { sku: string; qty?: number; strategy?: string },
  idempotencyKey?: string,
) {
  return api<ReserveResponse>("/reserve", {
    method: "POST",
    json,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
}

/** Reset a SKU to a known stock level and clear its orders — test isolation. */
export async function resetSku(sku: string, available: number): Promise<void> {
  await pool.query(
    `INSERT INTO products (sku, name) VALUES ($1, $1) ON CONFLICT (sku) DO NOTHING`,
    [sku],
  );
  await pool.query(`DELETE FROM orders WHERE sku = $1`, [sku]);
  await pool.query(
    `INSERT INTO inventory (sku, available, reserved, version) VALUES ($1, $2, 0, 0)
     ON CONFLICT (sku) DO UPDATE SET available = EXCLUDED.available, reserved = 0, version = 0`,
    [sku, available],
  );
}

export interface InventoryRow {
  available: number;
  reserved: number;
  version: number;
}

export async function inventoryOf(sku: string): Promise<InventoryRow> {
  const r = await pool.query<InventoryRow>(
    `SELECT available, reserved, version FROM inventory WHERE sku = $1`,
    [sku],
  );
  return r.rows[0]!;
}

export async function ordersOf(
  sku: string,
  status?: string,
): Promise<Array<{ id: string; qty: number; status: string }>> {
  const r = await pool.query<{ id: string; qty: number; status: string }>(
    status
      ? `SELECT id, qty, status FROM orders WHERE sku = $1 AND status = $2`
      : `SELECT id, qty, status FROM orders WHERE sku = $1`,
    status ? [sku, status] : [sku],
  );
  return r.rows;
}

export async function heldCount(sku: string): Promise<number> {
  return (await ordersOf(sku, "HELD")).length;
}

/** Scrape a single Prometheus counter/gauge sample from /metrics. */
export async function metricValue(
  metricsText: string,
  name: string,
  labels: Record<string, string> = {},
): Promise<number> {
  return readMetric(metricsText, name, labels);
}

export function readMetric(
  metricsText: string,
  name: string,
  labels: Record<string, string> = {},
): number {
  const wanted = Object.entries(labels);
  for (const line of metricsText.split("\n")) {
    if (!line.startsWith(name)) continue;
    if (line.startsWith("#")) continue;
    const match = /^([^\s{]+)(\{[^}]*\})?\s+(-?[\d.eE+]+)$/.exec(line.trim());
    if (!match || match[1] !== name) continue;
    const labelBlob = match[2] ?? "";
    const ok = wanted.every(([k, v]) => labelBlob.includes(`${k}="${v}"`));
    if (ok) return Number(match[3]);
  }
  return 0;
}

export async function fetchMetrics(): Promise<string> {
  const res = await api<string>("/metrics");
  return res.text;
}

/** Force a HELD order past its TTL so the background sweeper will release it. */
export async function expireOrder(orderId: string): Promise<void> {
  await pool.query(
    `UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1`,
    [orderId],
  );
}

/** Poll until `predicate` holds or the deadline passes. Returns success. */
export async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 200,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

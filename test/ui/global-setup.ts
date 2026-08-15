import { Pool } from "pg";

/**
 * The landing page renders live stock straight from the database, so the page
 * is only meaningful if the catalog exists. `SEED_ON_BOOT` deliberately no-ops
 * when the `products` table already has rows, so seed explicitly here rather
 * than depending on the boot flag having fired.
 */

const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? "postgresql://localhost:5432/holdfast_e2e";

const CATALOG: Array<[string, number]> = [
  ["MILK-1L", 100],
  ["EGGS-12", 50],
  ["BREAD-400G", 25],
];

export default async function globalSetup(): Promise<void> {
  const url = new URL(DATABASE_URL);
  const database = url.pathname.replace(/^\//, "");
  const local = ["localhost", "127.0.0.1", "::1", ""].includes(url.hostname);
  if (!local && !/(^|[-_])(e2e|test)([-_]|$)/i.test(database)) {
    throw new Error(
      `Refusing to seed "${url.hostname}/${database}" — point E2E_DATABASE_URL at a throwaway database.`,
    );
  }

  const pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
  try {
    for (const [sku, available] of CATALOG) {
      await pool.query(
        `INSERT INTO products (sku, name) VALUES ($1, $1) ON CONFLICT (sku) DO NOTHING`,
        [sku],
      );
      await pool.query(
        `INSERT INTO inventory (sku, available, reserved, version) VALUES ($1, $2, 0, 0)
         ON CONFLICT (sku) DO UPDATE SET available = EXCLUDED.available`,
        [sku, available],
      );
    }
  } finally {
    await pool.end();
  }
}

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Pool } from "pg";
import {
  E2E_DATABASE_URL,
  E2E_PORT,
  E2E_SWEEP_INTERVAL_MS,
  BASE_URL,
  assertSafeTestDatabase,
  describeDatabase,
} from "./env";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let server: ChildProcess | undefined;
/** Set by teardown so a deliberate SIGTERM isn't reported as a crash. */
let shuttingDown = false;

async function waitForHealth(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no attempt made";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/healthz`);
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body.ok === true) return;
        lastError = `/healthz returned ${JSON.stringify(body)}`;
      } else {
        lastError = `/healthz returned HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = (err as Error).message;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server on :${E2E_PORT} never became healthy — ${lastError}`);
}

/**
 * Prove the server under test writes to the database this suite inspects.
 *
 * Without this, every "the row was created" assertion is worthless: the server
 * could be a stale process from another session, bound to a different database,
 * and the suite would be reading a database nobody is writing to. So: place a
 * real reservation over HTTP and require the order count in OUR database to
 * move by exactly one. If it doesn't, abort before any test runs.
 */
async function assertServerWritesToOurDatabase(pool: Pool): Promise<void> {
  const sku = "E2E-CANARY";
  await pool.query(
    `INSERT INTO products (sku, name) VALUES ($1, $1) ON CONFLICT (sku) DO NOTHING`,
    [sku],
  );
  await pool.query(`DELETE FROM orders WHERE sku = $1`, [sku]);
  await pool.query(
    `INSERT INTO inventory (sku, available, reserved, version) VALUES ($1, 1, 0, 0)
     ON CONFLICT (sku) DO UPDATE SET available = 1, reserved = 0, version = 0`,
    [sku],
  );

  const before = await orderCount(pool, sku);
  const res = await fetch(`${BASE_URL}/reserve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sku, qty: 1 }),
  });
  if (res.status !== 201) {
    throw new Error(
      `canary reservation failed: expected HTTP 201, got ${res.status} ${await res.text()}`,
    );
  }
  const after = await orderCount(pool, sku);
  if (after !== before + 1) {
    throw new Error(
      `The server on :${E2E_PORT} is NOT writing to ${describeDatabase(E2E_DATABASE_URL)} ` +
        `(order count ${before} → ${after} after a successful reservation). ` +
        `Something else is answering that port, or it is bound to another database. ` +
        `Aborting so no test trusts a database nobody is writing to.`,
    );
  }
  await pool.query(`DELETE FROM orders WHERE sku = $1`, [sku]);
}

async function orderCount(pool: Pool, sku: string): Promise<number> {
  const r = await pool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM orders WHERE sku = $1`,
    [sku],
  );
  return r.rows[0]!.c;
}

export async function setup(): Promise<void> {
  assertSafeTestDatabase(E2E_DATABASE_URL);
  // eslint-disable-next-line no-console
  console.log(
    `[e2e] database ${describeDatabase(E2E_DATABASE_URL)} · server :${E2E_PORT}`,
  );

  // Migrate the throwaway database up front — the server may also do it on
  // boot, but the suite must not depend on that flag being set.
  await run("npx", ["tsx", "src/infra/migrate.ts"]);

  server = spawn("npx", ["tsx", "src/server.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DATABASE_URL: E2E_DATABASE_URL,
      PORT: String(E2E_PORT),
      SWEEP_INTERVAL_MS: String(E2E_SWEEP_INTERVAL_MS),
      // The suite seeds exactly the SKUs it needs; leave boot-seeding off so a
      // failure to seed can never be masked by the demo catalog.
      SEED_ON_BOOT: "false",
      RUN_MIGRATIONS_ON_BOOT: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Keep a bounded tail of the server log: it is only ever printed when the
  // server fails to boot or dies unexpectedly, so a passing run stays readable.
  const logs: string[] = [];
  const remember = (d: Buffer) => {
    logs.push(d.toString());
    if (logs.length > 200) logs.splice(0, logs.length - 200);
  };
  server.stdout?.on("data", remember);
  server.stderr?.on("data", remember);
  server.on("exit", (code) => {
    if (!shuttingDown && code !== 0) {
      // eslint-disable-next-line no-console
      console.error(`[e2e] server exited early (${code}):\n${logs.join("")}`);
    }
  });

  try {
    await waitForHealth();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[e2e] server log:\n${logs.join("")}`);
    throw err;
  }

  const pool = new Pool({ connectionString: E2E_DATABASE_URL, max: 2 });
  try {
    await assertServerWritesToOurDatabase(pool);
  } finally {
    await pool.end();
  }
}

export async function teardown(): Promise<void> {
  if (!server || server.exitCode !== null) return;
  shuttingDown = true;
  const stopped = new Promise<void>((resolve) => server!.on("exit", () => resolve()));
  server.kill("SIGTERM");
  await Promise.race([stopped, new Promise((r) => setTimeout(r, 5_000))]);
  if (server.exitCode === null) server.kill("SIGKILL");
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: E2E_DATABASE_URL },
      stdio: "inherit",
    });
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`)),
    );
    child.on("error", reject);
  });
}

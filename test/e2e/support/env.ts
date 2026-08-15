/**
 * E2E environment resolution + the production-safety guard.
 *
 * The E2E suite issues real writes (and destructive resets) against whatever
 * database it is pointed at, so it deliberately does NOT read `DATABASE_URL` —
 * that variable is the dev/prod connection and an accidental inherit would let
 * `npm run test:e2e` wipe real inventory. It reads `E2E_DATABASE_URL` and
 * defaults to a dedicated local database.
 */

export const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? "postgresql://localhost:5432/holdfast_e2e";

export const E2E_PORT = Number(process.env.E2E_PORT ?? 3201);
export const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;

/** Sweeper tick for the server under test — fast, so expiry is testable. */
export const E2E_SWEEP_INTERVAL_MS = Number(
  process.env.E2E_SWEEP_INTERVAL_MS ?? 1000,
);

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", ""]);

/**
 * Refuse to run against anything that isn't obviously a throwaway database.
 *
 * Allowed: a local host (developer machine / CI service container), or any host
 * whose database name is explicitly marked as a test database. Everything else
 * — a managed Postgres URL pasted into the env, a staging box — aborts the run
 * before a single row is touched.
 */
export function assertSafeTestDatabase(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`E2E_DATABASE_URL is not a valid URL: ${url}`);
  }

  const host = parsed.hostname.toLowerCase();
  const database = parsed.pathname.replace(/^\//, "");
  const isLocal = LOCAL_HOSTS.has(host);
  const looksLikeTestDb = /(^|[-_])(e2e|test)([-_]|$)/i.test(database);

  if (!isLocal && !looksLikeTestDb) {
    throw new Error(
      `Refusing to run the E2E suite against "${host}/${database}". ` +
        `The suite truncates and rewrites inventory. Point E2E_DATABASE_URL at a ` +
        `local database, or name the database with an "e2e"/"test" suffix.`,
    );
  }
  if (!database) {
    throw new Error(`E2E_DATABASE_URL has no database name: ${url}`);
  }
}

/** Redacted form for logs — never print credentials. */
export function describeDatabase(url: string): string {
  try {
    const p = new URL(url);
    return `${p.hostname || "localhost"}:${p.port || "5432"}${p.pathname}`;
  } catch {
    return "<unparseable>";
  }
}

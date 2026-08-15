import { describe, it, expect, afterAll } from "vitest";
import {
  api,
  pool,
  reserve,
  resetSku,
  fetchMetrics,
  readMetric,
} from "./support/client";

afterAll(async () => {
  await pool.end();
});

describe("GET /healthz", () => {
  it("serves a liveness signal (the platform health check path)", async () => {
    const res = await api<{ ok: boolean }>("/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
  });
});

describe("GET /metrics", () => {
  it("serves Prometheus text with the documented metric families", async () => {
    const res = await api<string>("/metrics");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    expect(res.headers.get("content-type")).toMatch(/version=0\.0\.4/);

    for (const metric of [
      "qc_reservations_total",
      "qc_reservation_duration_seconds",
      "qc_optimistic_cas_attempts",
      "qc_cas_retries_total",
      "process_cpu_user_seconds_total", // default runtime metrics are registered
    ]) {
      expect(res.text, `missing metric ${metric}`).toContain(metric);
    }
    // Every family carries HELP/TYPE, or Prometheus rejects the scrape.
    expect(res.text).toMatch(/# HELP qc_reservations_total/);
    expect(res.text).toMatch(/# TYPE qc_reservations_total counter/);
  });

  it("counters actually move when traffic flows", async () => {
    const sku = "E2E-METRICS-MOVE";
    await resetSku(sku, 3);

    const before = await fetchMetrics();
    const okBefore = readMetric(before, "qc_reservations_total", {
      strategy: "atomic",
      result: "ok",
    });
    const shortBefore = readMetric(before, "qc_reservations_total", {
      strategy: "atomic",
      result: "INSUFFICIENT_STOCK",
    });
    const durationCountBefore = readMetric(before, "qc_reservation_duration_seconds_count", {
      strategy: "atomic",
    });

    // 3 succeed, 2 fail out-of-stock.
    for (let i = 0; i < 5; i++) await reserve({ sku, qty: 1 });

    const after = await fetchMetrics();
    expect(
      readMetric(after, "qc_reservations_total", { strategy: "atomic", result: "ok" }),
    ).toBe(okBefore + 3);
    expect(
      readMetric(after, "qc_reservations_total", {
        strategy: "atomic",
        result: "INSUFFICIENT_STOCK",
      }),
    ).toBe(shortBefore + 2);
    // Latency was observed for all five attempts.
    expect(
      readMetric(after, "qc_reservation_duration_seconds_count", { strategy: "atomic" }),
    ).toBe(durationCountBefore + 5);
  });

  it("labels failures by reason so a dashboard can separate stock-outs from errors", async () => {
    const before = readMetric(await fetchMetrics(), "qc_reservations_total", {
      strategy: "atomic",
      result: "NOT_FOUND",
    });

    await reserve({ sku: "E2E-METRICS-GHOST-SKU", qty: 1 });

    expect(
      readMetric(await fetchMetrics(), "qc_reservations_total", {
        strategy: "atomic",
        result: "NOT_FOUND",
      }),
    ).toBe(before + 1);
  });

  it("the CAS-contention counter climbs under optimistic contention", async () => {
    const sku = "E2E-METRICS-CAS";
    // Stock everyone can win, so the counter measures contention, not stock-outs.
    await resetSku(sku, 200);

    const before = readMetric(await fetchMetrics(), "qc_cas_retries_total");

    const responses = await Promise.all(
      Array.from({ length: 60 }, () => reserve({ sku, qty: 1, strategy: "optimistic" })),
    );
    expect(responses.every((r) => r.status === 201)).toBe(true);

    const after = readMetric(await fetchMetrics(), "qc_cas_retries_total");
    expect(after).toBeGreaterThan(before);
  });

  it("per-strategy latency is recorded separately", async () => {
    const sku = "E2E-METRICS-PER-STRATEGY";
    await resetSku(sku, 30);

    for (const strategy of ["pessimistic", "optimistic"] as const) {
      const before = readMetric(
        await fetchMetrics(),
        "qc_reservation_duration_seconds_count",
        { strategy },
      );
      await reserve({ sku, qty: 1, strategy });
      const after = readMetric(
        await fetchMetrics(),
        "qc_reservation_duration_seconds_count",
        { strategy },
      );
      expect(after, strategy).toBe(before + 1);
    }
  });
});

describe("unknown routes", () => {
  it("404s instead of erroring", async () => {
    const res = await api("/definitely-not-a-route");
    expect(res.status).toBe(404);
  });
});

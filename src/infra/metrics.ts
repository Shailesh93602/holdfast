import client from "prom-client";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const reservationsTotal = new client.Counter({
  name: "qc_reservations_total",
  help: "Reservation attempts by strategy and result",
  labelNames: ["strategy", "result"] as const,
  registers: [registry],
});

export const reservationDuration = new client.Histogram({
  name: "qc_reservation_duration_seconds",
  help: "End-to-end reservation latency by strategy",
  labelNames: ["strategy"] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
});

export const optimisticCasAttempts = new client.Histogram({
  name: "qc_optimistic_cas_attempts",
  help: "Compare-and-swap attempts per successful optimistic reservation",
  buckets: [1, 2, 3, 5, 8, 13, 21],
  registers: [registry],
});

/**
 * Lock-path contention counter. Incremented on every lost optimistic CAS race
 * (the version moved out from under us, forcing a re-read). Unlike
 * qc_optimistic_cas_attempts — a histogram recorded only at the HTTP layer for
 * *successful* reservations — this fires from inside the strategy itself, so it
 * captures contention on every code path (HTTP, basket, RETRY_EXHAUSTED) and
 * even when no reservation ultimately succeeds.
 *
 * Why an operator needs it: on a hot SKU (last units of a flash-sale item)
 * rising `rate(qc_cas_retries_total)` is the leading indicator of contention —
 * it climbs *before* reservations start failing with RETRY_EXHAUSTED, i.e.
 * before contention turns into dropped sales. It's the metric you alert on.
 */
export const casRetriesTotal = new client.Counter({
  name: "qc_cas_retries_total",
  help: "Lost optimistic compare-and-swap races (hot-row contention); leading indicator before RETRY_EXHAUSTED failures",
  registers: [registry],
});

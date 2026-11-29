/**
 * Machine-relative time budgets for tests.
 *
 * A budget written as `ms < 4_000` measures the runner as much as the code: on 2026-11-29 the
 * same cold start took 1.65-1.85 s on this machine and 4.36-5.81 s on the CI runners, and six
 * jobs went red while no product code had changed. Raising the number only moves the cliff.
 *
 * So a budget is written in one of two machine-independent shapes:
 *
 *   1. A ratio between two measurements taken in the same run (the `describe` block), e.g. "a
 *      warm served query must stay well under a cold process". Machine speed cancels, so a
 *      runner twice as slow passes and a ten-fold regression in our own work does not.
 *   2. A product deadline (a `setTimeout`, identical on every machine) plus a multiple of a
 *      per-machine unit cost measured right here, e.g. "the filter must be cut off within its
 *      5 s job deadline plus three measured worker round trips".
 *
 * `measureUnit` is what makes the second shape possible: it times the cheapest thing the caller
 * can run (usually a process spawn + module load, which is exactly the part that scales with the
 * machine) and returns the median of a few runs so one scheduling hiccup cannot set the budget.
 */

/** Median of the samples (even counts average the two middle values). Keeps one outlier out. */
export function medianMs(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Time `run` a few times and return the median in milliseconds, never below 1 ms.
 *
 * Pass the cheapest measurable unit the caller has: a CLI spawn (`node dist/src/cli.js
 * --version`), a worker round trip, one indexed note. Do not pass the operation under test — the
 * point is a reference that stays proportional when the machine gets slower.
 */
export function measureUnit(run: () => number, runs = 5): number {
  const samples: number[] = [];
  for (let index = 0; index < runs; index += 1) samples.push(run());
  return Math.max(medianMs(samples), 1);
}

/** "1234ms = 9.8 units (unit 126ms)" - for assertion messages, so failures stay diagnosable. */
export function describeMs(ms: number, unit: number): string {
  return `${String(Math.round(ms))}ms = ${(ms / unit).toFixed(1)} units (unit ${String(Math.round(unit))}ms)`;
}

/**
 * Condition-based waiting for tests.
 *
 * A fixed sleep asserts "the machine was fast enough"; this helper asserts
 * "the observable state arrived". The ceiling is a diagnostic budget for a
 * stuck product or fixture, not a performance assertion: on expiry the error
 * names the condition and the elapsed time instead of reporting a product bug.
 *
 * Poll sites only used as an interval inside an existing loop should keep
 * their interval; this helper owns the loop itself.
 */
export interface WaitUntilOptions {
  /** Hang ceiling in milliseconds. Defaults to 5s, matching the repo's waitFor convention. */
  timeoutMs?: number;
  /** Poll interval in milliseconds. */
  intervalMs?: number;
  /** Named in the timeout error so a red run says which condition never arrived. */
  label?: string;
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 5_000, intervalMs = 10, label = 'condition' }: WaitUntilOptions = {},
): Promise<void> {
  const started = performance.now();
  for (;;) {
    if (await predicate()) return;
    const elapsed = performance.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(
        `waitUntil(${label}) timed out after ${String(Math.round(elapsed))}ms ` +
          `(ceiling ${String(timeoutMs)}ms)`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

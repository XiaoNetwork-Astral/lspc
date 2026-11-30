/**
 * Polling for tests that wait on an observable condition, such as a trace
 * line, an event, a flag, or a process exiting. Tests use it instead of sleeping
 * for a guessed duration.
 */

/**
 * Calls `check` until it returns a truthy value and resolves to that value.
 * Throws `Timed out waiting for <label>` when `timeoutMs` passes first.
 */
export async function waitFor(check, { timeoutMs = 5000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

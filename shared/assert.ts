import { logger } from './logger.js';

/** Throws an AssertionError with contextual diagnostics when a condition fails. */
export function assertTrue(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

/** Verifies strict equality (`===`) between actual and expected values. */
export function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected ${String(expected)}, got ${String(actual)}`);
  }
}

/** Verifies numeric value falls within an inclusive `[min, max]` range. */
export function assertBetween(actual: number, min: number, max: number, message: string): void {
  if (actual < min || actual > max) {
    throw new Error(`Assertion failed (${message}): expected ${actual} to be within [${min}, ${max}]`);
  }
}

/** Runs a named demo/verification function with uniform pass/fail reporting. */
export async function runVerification(name: string, fn: () => Promise<void>): Promise<void> {
  const start = performance.now();
  try {
    await fn();
    const ms = (performance.now() - start).toFixed(0);
    logger.success(name, `All assertions passed in ${ms}ms`);
  } catch (err) {
    logger.error(name, 'Verification failed', err);
    throw err;
  }
}

/**
 * @ist/sesh-core - Result utilities
 * Helper functions for working with Result<T, E> types
 */

import type { Result, ResultOk, ResultErr } from './types';

/**
 * Create a successful result
 */
export function ok<T>(data: T): ResultOk<T> {
  return { success: true, data };
}

/**
 * Create an error result
 */
export function err<E = string>(error: E): ResultErr<E> {
  return { success: false, error };
}

/**
 * Check if result is successful
 */
export function isOk<T, E>(result: Result<T, E>): result is ResultOk<T> {
  return result.success === true;
}

/**
 * Check if result is an error
 */
export function isErr<T, E>(result: Result<T, E>): result is ResultErr<E> {
  return result.success === false;
}

/**
 * Unwrap a result, throwing if it's an error
 */
export function unwrap<T, E>(result: Result<T, E>): T {
  if (isOk(result)) {
    return result.data;
  }
  throw new Error(String(result.error));
}

/**
 * Unwrap a result with a default value
 */
export function unwrapOr<T, E>(result: Result<T, E>, defaultValue: T): T {
  if (isOk(result)) {
    return result.data;
  }
  return defaultValue;
}

/**
 * Map the data of a successful result
 */
export function map<T, U, E>(
  result: Result<T, E>,
  fn: (data: T) => U
): Result<U, E> {
  if (isOk(result)) {
    return ok(fn(result.data));
  }
  return result;
}

/**
 * Map the error of a failed result
 */
export function mapErr<T, E, F>(
  result: Result<T, E>,
  fn: (error: E) => F
): Result<T, F> {
  if (isErr(result)) {
    return err(fn(result.error));
  }
  return result;
}

/**
 * Chain results (flatMap)
 */
export function andThen<T, U, E>(
  result: Result<T, E>,
  fn: (data: T) => Result<U, E>
): Result<U, E> {
  if (isOk(result)) {
    return fn(result.data);
  }
  return result;
}

/**
 * Convert a promise to a Result
 */
export async function fromPromise<T, E = string>(
  promise: Promise<T>,
  errorMapper?: (e: unknown) => E
): Promise<Result<T, E>> {
  try {
    const data = await promise;
    return ok(data);
  } catch (e) {
    if (errorMapper) {
      return err(errorMapper(e));
    }
    return err(e instanceof Error ? e.message : String(e)) as Result<T, E>;
  }
}

/**
 * Try executing a function and return a Result
 */
export function tryCatch<T, E = string>(
  fn: () => T,
  errorMapper?: (e: unknown) => E
): Result<T, E> {
  try {
    return ok(fn());
  } catch (e) {
    if (errorMapper) {
      return err(errorMapper(e));
    }
    return err(e instanceof Error ? e.message : String(e)) as Result<T, E>;
  }
}

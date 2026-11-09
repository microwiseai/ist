/**
 * @ist/istate - Result helpers (self-contained)
 *
 * Self-contained `ok`/`err` constructors for the {@link Result} shape; this
 * package has no runtime dependencies.
 */

import type { ResultOk, ResultErr } from './types';

/** Create a successful result. */
export function ok<T>(data: T): ResultOk<T> {
  return { success: true, data };
}

/** Create an error result. */
export function err<E = string>(error: E): ResultErr<E> {
  return { success: false, error };
}

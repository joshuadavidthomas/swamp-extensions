// SPDX-License-Identifier: MIT
/** Time limits and cancellable pauses shared by both transports. @module */
import { T3TransportError } from "./errors.ts";

/** Limits applied to one operation. */
export interface Deadline {
  label: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Run an operation with a signal that aborts on timeout or caller cancellation. */
export async function withDeadline<T>(
  { label, timeoutMs, signal }: Deadline,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  // Racing the abort ends the wait even if the operation is slow to notice it.
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true },
    );
  });
  const timer = setTimeout(
    () =>
      controller.abort(
        new T3TransportError(
          `${label} timed out after ${timeoutMs} ms. A change may still have been applied; check before retrying.`,
        ),
      ),
    timeoutMs,
  );
  try {
    return await Promise.race([run(controller.signal), aborted]);
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

/** Sleep until the delay passes or the caller cancels. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

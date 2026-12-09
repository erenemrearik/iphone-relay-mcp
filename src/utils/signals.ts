import { RelayError } from "../errors.ts";

export interface LinkedSignal {
  readonly signal: AbortSignal;
  /** Removes the listeners added to the source signals. */
  dispose(): void;
}

/**
 * Aborts when any source aborts, with that source's reason. Same idea as `AbortSignal.any`, which
 * only exists from Node 20.3; `engines` allows Node 20.0.
 */
export function linkSignals(sources: readonly (AbortSignal | undefined)[]): LinkedSignal {
  const controller = new AbortController();
  const present = sources.filter((source): source is AbortSignal => source !== undefined);
  const listeners = present.map((source) => {
    const onAbort = (): void => controller.abort(source.reason);
    source.addEventListener("abort", onAbort, { once: true });
    return { source, onAbort };
  });
  const already = present.find((source) => source.aborted);
  if (already !== undefined) controller.abort(already.reason);
  return {
    signal: controller.signal,
    dispose: () => listeners.forEach(({ source, onAbort }) => source.removeEventListener("abort", onAbort)),
  };
}

/** Resolves after `ms`, or rejects with the abort reason (a RelayError when it is one). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (): void => {
      const reason: unknown = signal?.reason;
      reject(reason instanceof RelayError ? reason : new RelayError("lock_aborted", "The request was cancelled."));
    };
    if (signal?.aborted === true) {
      fail();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      fail();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

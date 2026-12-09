import { cancellationError, RelayError } from "../errors.ts";
import { linkSignals } from "../utils/signals.ts";
import type { RequestContext, ToolContext } from "./context.ts";
import { plural } from "./result.ts";

export interface HeldDevice {
  /** Aborts when the client cancels, the server shuts down or the device lock is lost. */
  readonly signal: AbortSignal;
  readonly waitedMs: number;
}

/**
 * Waits in the device queue, runs `task` while holding the device, and always releases it,
 * on success, failure, cancel and timeout alike. A failed release is logged, not returned: the
 * lock manager retries it and stale recovery frees the device in the worst case.
 */
export async function withDevice<T>(
  context: Pick<ToolContext, "lock" | "log">,
  label: string,
  request: RequestContext,
  task: (held: HeldDevice) => Promise<T>,
): Promise<T> {
  const handle = await context.lock
    .acquire({
      label,
      signal: request.signal,
      onWait: ({ ahead }) => request.progress?.(`Waiting for the device: ${plural(ahead, "job")} ahead.`),
    })
    .catch((error: unknown) => {
      // Prefer the cancel reason (for example a server shutdown) over a generic "cancelled".
      throw request.signal.aborted ? cancellationError(request.signal, asRelayError(error)) : error;
    });
  const linked = linkSignals([request.signal, handle.signal]);
  try {
    return await task({ signal: linked.signal, waitedMs: handle.waitedMs });
  } finally {
    linked.dispose();
    await handle.release().catch((error: unknown) => context.log(`Could not release the device lock: ${String(error)}`));
  }
}

function asRelayError(error: unknown): RelayError {
  return error instanceof RelayError ? error : new RelayError("lock_aborted", String(error));
}

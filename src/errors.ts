/**
 * Every failure the server can explain to an agent carries a `kind`, so tool handlers can map
 * it to an actionable message without parsing error strings.
 */
export type RelayErrorKind =
  | "invalid_input"
  | "command_not_found"
  | "spawn_failed"
  | "image_failed"
  | "no_device"
  | "device_not_found"
  | "device_locked"
  | "device_unsupported"
  | "device_command_failed"
  | "build_failed"
  | "app_not_found"
  | "lock_timeout"
  | "lock_aborted"
  | "lock_lost"
  | "lock_io"
  | "shutting_down";

export class RelayError extends Error {
  readonly kind: RelayErrorKind;

  constructor(kind: RelayErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RelayError";
    this.kind = kind;
  }
}

export function isRelayError(value: unknown, kind?: RelayErrorKind): value is RelayError {
  return value instanceof RelayError && (kind === undefined || value.kind === kind);
}

/** Node.js system errors expose a string `code` such as `ENOENT`. */
export function errorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) {
    return undefined;
  }
  const { code } = value;
  return typeof code === "string" ? code : undefined;
}

/**
 * The error to throw after an aborted command: the abort reason when it is a RelayError (for
 * example `lock_lost` from the device lock), otherwise `fallback`.
 */
export function cancellationError(signal: AbortSignal | undefined, fallback: RelayError): RelayError {
  const reason: unknown = signal?.reason;
  return reason instanceof RelayError ? reason : fallback;
}

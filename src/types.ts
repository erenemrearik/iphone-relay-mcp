/** One agent job waiting for, or holding, the device. Stored in `~/.iphone-relay/lock.json`. */
export interface LockEntry {
  /** Unique per acquire call, so two jobs from the same process never collide. */
  readonly id: string;
  /** Process that owns the job. A dead pid makes the entry stale. */
  readonly pid: number;
  /** Human-readable job name, usually the Xcode scheme. */
  readonly label: string;
  readonly enqueuedAt: number;
  /** Refreshed while the owner is alive; an old heartbeat makes the entry stale. */
  readonly heartbeatAt: number;
}

export interface LockHolder extends LockEntry {
  readonly acquiredAt: number;
}

export interface LockState {
  readonly version: 1;
  readonly holder: LockHolder | null;
  /** FIFO order: index 0 is next in line. */
  readonly queue: readonly LockEntry[];
}

export interface QueueStatus {
  readonly state: "idle" | "busy";
  readonly holder: {
    readonly label: string;
    readonly pid: number;
    readonly heldForMs: number;
  } | null;
  readonly waiting: readonly {
    readonly label: string;
    readonly pid: number;
    readonly waitingForMs: number;
  }[];
}

/** A compressed image ready to return as MCP image content. */
export interface ImagePayload {
  readonly base64: string;
  readonly mimeType: "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { errorCode, RelayError } from "../errors.ts";
import type { LockEntry, LockState, QueueStatus } from "../types.ts";
import { resolveInside } from "../utils/pathSafety.ts";
import { FileMutex, ioError } from "./fileMutex.ts";
import {
  EMPTY_STATE,
  enqueue,
  jobsAhead,
  parseState,
  promote,
  pruneStale,
  removeEntry,
  toStatus,
  touch,
  type StaleCheck,
} from "./lockState.ts";

export { pruneStale } from "./lockState.ts";

export const DEFAULT_STALE_MS = 180_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_MAX_WAIT_MS = 15 * 60_000;
const MAX_LABEL_LENGTH = 120;
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_RETRY_MS = 50;
const LOCK_FILE = "lock.json";

export interface LockManagerOptions {
  /** Directory for lock files. Default: `$IPHONE_RELAY_HOME` or `~/.iphone-relay`. */
  readonly dir?: string;
  /** A holder or waiter silent for longer than this is dropped. Default 180 s. */
  readonly staleMs?: number;
  /** How often a waiter checks whether it is its turn. */
  readonly pollMs?: number;
  /** How often a live job refreshes its heartbeat. Must be below `staleMs`. */
  readonly heartbeatMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
}

export interface WaitInfo {
  /** Jobs ahead of this one, including the current holder. */
  readonly ahead: number;
  readonly status: QueueStatus;
}

export interface AcquireOptions {
  /** Shown to other agents in queue_status, usually the Xcode scheme. */
  readonly label: string;
  readonly maxWaitMs?: number;
  readonly signal?: AbortSignal;
  /** Called whenever this job's position in the queue changes. */
  readonly onWait?: (info: WaitInfo) => void;
}

export interface LockHandle {
  readonly id: string;
  readonly label: string;
  readonly waitedMs: number;
  /**
   * Aborts if the lock is lost while held (for example the Mac slept past the stale timeout and
   * another job took the device). Pass it to every device command so the job stops at once.
   */
  readonly signal: AbortSignal;
  /** Idempotent; retried on failure. Always call it in a `finally` block. */
  release(): Promise<void>;
}

interface Heartbeat {
  /** Stops future beats at once. Safe to call from inside a beat. */
  halt(): void;
  /** Stops future beats and waits for one already in flight. */
  stop(): Promise<void>;
}

export function defaultRelayHome(): string {
  const fromEnv = process.env["IPHONE_RELAY_HOME"];
  return fromEnv !== undefined && fromEnv !== "" ? resolve(fromEnv) : join(homedir(), ".iphone-relay");
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return errorCode(error) === "EPERM";
  }
}

/**
 * Cross-process FIFO lock for the shared iPhone. State lives in `lock.json`; every change happens
 * under a file mutex and is written atomically, so separate MCP server processes (one per agent
 * session) can share one device safely.
 */
export class LockManager {
  readonly #dir: string;
  readonly #lockPath: string;
  readonly #mutex: FileMutex;
  readonly #staleMs: number;
  readonly #pollMs: number;
  readonly #heartbeatMs: number;
  readonly #isProcessAlive: (pid: number) => boolean;
  readonly #held = new Map<string, LockHandle>();

  constructor(options: LockManagerOptions = {}) {
    this.#dir = resolve(options.dir ?? defaultRelayHome());
    this.#lockPath = resolveInside(this.#dir, LOCK_FILE);
    this.#staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.#pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.#heartbeatMs = options.heartbeatMs ?? Math.floor(this.#staleMs / 6);
    this.#isProcessAlive = options.isProcessAlive ?? isProcessAlive;
    this.#mutex = new FileMutex(`${this.#lockPath}.mutex`, this.#isProcessAlive);
    if (!(this.#heartbeatMs > 0 && this.#heartbeatMs < this.#staleMs && this.#pollMs > 0)) {
      throw new RelayError("invalid_input", "Lock timings must satisfy 0 < heartbeatMs < staleMs and pollMs > 0.");
    }
  }

  /** Waits in line for the device. Rejects with `lock_timeout` or `lock_aborted`. */
  async acquire(options: AcquireOptions): Promise<LockHandle> {
    const label = options.label.trim();
    const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    if (label === "" || label.length > MAX_LABEL_LENGTH) {
      throw new RelayError("invalid_input", `Lock label must be 1 to ${String(MAX_LABEL_LENGTH)} characters.`);
    }
    if (!(maxWaitMs > 0)) throw new RelayError("invalid_input", "maxWaitMs must be positive.");

    const started = Date.now();
    const entry: LockEntry = { id: randomUUID(), pid: process.pid, label, enqueuedAt: started, heartbeatAt: started };
    await this.#update((state) => enqueue(this.#prune(state, started), entry));
    try {
      return await this.#waitForTurn(entry, maxWaitMs, options);
    } catch (error) {
      await this.#removeWithRetry(entry.id, "leave the queue");
      throw error;
    }
  }

  /** Read-only snapshot for `queue_status`. Never takes the device lock. */
  async status(): Promise<QueueStatus> {
    const now = Date.now();
    return toStatus(pruneStale(await this.#readState(false), this.#staleCheck(now)), now);
  }

  /** Releases every lock this instance holds. Used on shutdown. */
  async releaseAll(): Promise<void> {
    await Promise.all([...this.#held.values()].map((handle) => handle.release()));
  }

  async #waitForTurn(entry: LockEntry, maxWaitMs: number, options: AcquireOptions): Promise<LockHandle> {
    let lastAhead = -1;
    for (;;) {
      if (isAborted(options.signal)) throw abortedError();
      const now = Date.now();
      const state = await this.#update((current) => this.#advance(current, entry, now));
      if (state.holder?.id === entry.id) {
        // The request may have been cancelled during that last update; acquire's cleanup frees it.
        if (isAborted(options.signal)) throw abortedError();
        return this.#createHandle(entry, now - entry.enqueuedAt);
      }

      const ahead = jobsAhead(state, entry.id) ?? 0;
      if (now - entry.enqueuedAt >= maxWaitMs) throw timeoutError(toStatus(state, now), ahead);
      if (ahead !== lastAhead) {
        lastAhead = ahead;
        options.onWait?.({ ahead, status: toStatus(state, now) });
      }
      await this.#pause(options.signal);
    }
  }

  /** One queue step for a waiter: prune, rejoin if dropped, heartbeat, take the device if free. */
  #advance(state: LockState, entry: LockEntry, now: number): LockState {
    const pruned = this.#prune(state, now);
    const present = pruned.holder?.id === entry.id || pruned.queue.some((e) => e.id === entry.id);
    if (!present) {
      console.error(`[iphone-relay] Job "${entry.label}" was dropped as stale while waiting; rejoining the queue.`);
    }
    const withEntry = present ? pruned : enqueue(pruned, { ...entry, heartbeatAt: now });
    return promote(touch(withEntry, entry.id, now, this.#heartbeatMs), entry.id, now);
  }

  #createHandle(entry: LockEntry, waitedMs: number): LockHandle {
    const lost = new AbortController();
    const markLost = (reason: string): void => {
      if (lost.signal.aborted) return;
      heartbeat.halt();
      console.error(`[iphone-relay] Lost the device lock for "${entry.label}": ${reason}`);
      lost.abort(new RelayError("lock_lost", `Lost the device lock: ${reason} Retry the request.`));
    };
    const heartbeat = this.#startHeartbeat(entry.id, markLost);

    let releasing: Promise<void> | null = null;
    const handle: LockHandle = {
      id: entry.id,
      label: entry.label,
      waitedMs,
      signal: lost.signal,
      release: () => {
        releasing ??= this.#release(entry.id, heartbeat).catch((error: unknown) => {
          releasing = null; // allow a later retry
          throw error;
        });
        return releasing;
      },
    };
    this.#held.set(entry.id, handle);
    return handle;
  }

  /**
   * Refreshes the holder's heartbeat every `heartbeatMs`, one update at a time. `stop` waits for
   * an update already in flight, so nothing touches the queue file after a release, and a late
   * update cannot mistake its own release for a lost lock.
   */
  #startHeartbeat(id: string, markLost: (reason: string) => void): Heartbeat {
    let stopped = false;
    let inFlight: Promise<void> | null = null;
    let lastBeat = Date.now();
    const beat = async (): Promise<void> => {
      try {
        const state = await this.#update((current) => touch(current, id, Date.now(), 0));
        lastBeat = Date.now();
        if (!stopped && state.holder?.id !== id) markLost("another job took the device after this one went silent.");
      } catch (error) {
        if (stopped) return;
        console.error("[iphone-relay] Failed to refresh the device lock:", error);
        if (Date.now() - lastBeat > this.#staleMs) markLost("the lock file could not be updated.");
      }
    };
    const timer = setInterval(() => {
      if (stopped || inFlight !== null) return;
      inFlight = beat().finally(() => {
        inFlight = null;
      });
    }, this.#heartbeatMs);
    timer.unref();

    const halt = (): void => {
      stopped = true;
      clearInterval(timer);
    };
    return {
      halt,
      stop: async () => {
        halt();
        await inFlight;
      },
    };
  }

  async #release(id: string, heartbeat: Heartbeat): Promise<void> {
    await heartbeat.stop();
    await this.#retry(() => this.#update((state) => removeEntry(state, id)));
    this.#held.delete(id);
  }

  async #removeWithRetry(id: string, action: string): Promise<void> {
    try {
      await this.#retry(() => this.#update((state) => removeEntry(state, id)));
    } catch (error) {
      console.error(`[iphone-relay] Failed to ${action}; the entry expires after the stale timeout:`, error);
    }
  }

  async #retry<T>(task: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await task();
      } catch (error) {
        if (attempt >= CLEANUP_ATTEMPTS) throw error;
        await sleep(CLEANUP_RETRY_MS * attempt);
      }
    }
  }

  async #pause(signal: AbortSignal | undefined): Promise<void> {
    try {
      await sleep(this.#pollMs, undefined, signal === undefined ? {} : { signal });
    } catch (error) {
      if (signal?.aborted === true) throw abortedError();
      throw error;
    }
  }

  #prune(state: LockState, now: number): LockState {
    const pruned = pruneStale(state, this.#staleCheck(now));
    const holder = state.holder;
    if (holder !== null && pruned.holder === null) {
      console.error(`[iphone-relay] Recovered a stale device lock held by "${holder.label}" (pid ${String(holder.pid)}).`);
    }
    return pruned;
  }

  #staleCheck(now: number): StaleCheck {
    return { now, staleMs: this.#staleMs, isProcessAlive: this.#isProcessAlive };
  }

  /** Read-modify-write under the mutex. Writes only when `change` returns a new state. */
  async #update(change: (state: LockState) => LockState): Promise<LockState> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    return this.#mutex.withLock(async (ensureHeld) => {
      const current = await this.#readState(true);
      const next = change(current);
      if (next !== current) await this.#writeState(next, ensureHeld);
      return next;
    });
  }

  /** With `quarantine`, an unreadable file is moved aside (kept for inspection) before reuse. */
  async #readState(quarantine: boolean): Promise<LockState> {
    let text: string;
    try {
      text = await readFile(this.#lockPath, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return EMPTY_STATE;
      throw ioError("read the queue file", error);
    }
    const state = parseState(text);
    if (state !== null) return state;
    if (quarantine) {
      const aside = `${this.#lockPath}.corrupt-${String(Date.now())}`;
      await rename(this.#lockPath, aside).catch(() => undefined);
      console.error(`[iphone-relay] The queue file was unreadable; moved it to ${aside} and treated the device as idle.`);
    }
    return EMPTY_STATE;
  }

  async #writeState(state: LockState, ensureHeld: () => Promise<void>): Promise<void> {
    const tempPath = `${this.#lockPath}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await ensureHeld();
      await rename(tempPath, this.#lockPath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error instanceof RelayError ? error : ioError("write the queue file", error);
    }
  }
}

/** A function call, so TypeScript does not narrow `aborted` across awaits. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortedError(): RelayError {
  return new RelayError("lock_aborted", "Stopped waiting for the device because the request was cancelled.");
}

function timeoutError(status: QueueStatus, ahead: number): RelayError {
  const jobs = `${String(ahead)} job${ahead === 1 ? "" : "s"} ahead of you`;
  const holder = status.holder;
  const detail =
    holder === null
      ? `Device busy: ${jobs}.`
      : `Device busy: "${holder.label}" (pid ${String(holder.pid)}) has held it for ${String(Math.round(holder.heldForMs / 1000))}s; ${jobs}.`;
  return new RelayError("lock_timeout", `${detail} Retry later or call queue_status.`);
}

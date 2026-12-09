import { randomUUID } from "node:crypto";
import { link, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { errorCode, RelayError } from "../errors.ts";

const STALE_MS = 10_000;
const TIMEOUT_MS = 30_000;
const RETRY_MS = 10;

/**
 * A cross-process mutex backed by a file created with `O_EXCL`. The file holds a unique token,
 * so an owner only ever removes its own mutex, and an abandoned mutex (dead owner or older than
 * 10 s) is broken by renaming it away and checking the token before deleting it.
 */
export class FileMutex {
  readonly #path: string;
  readonly #isProcessAlive: (pid: number) => boolean;

  constructor(path: string, isProcessAlive: (pid: number) => boolean) {
    this.#path = path;
    this.#isProcessAlive = isProcessAlive;
  }

  /** Runs `task` while holding the mutex. `ensureHeld` throws if the mutex was taken over. */
  async withLock<T>(task: (ensureHeld: () => Promise<void>) => Promise<T>): Promise<T> {
    const token = await this.#lock();
    try {
      return await task(() => this.#ensureHeld(token));
    } finally {
      await this.#unlock(token);
    }
  }

  async #lock(): Promise<string> {
    const token = `${String(process.pid)} ${randomUUID()}`;
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      try {
        await writeFile(this.#path, token, { flag: "wx", mode: 0o600 });
        return token;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw ioError("lock the queue file", error);
      }
      await this.#breakIfAbandoned();
      if (Date.now() > deadline) {
        throw new RelayError(
          "lock_io",
          `The queue file stayed locked for ${String(TIMEOUT_MS / 1000)}s. Delete ${this.#path} and retry.`,
        );
      }
      await sleep(RETRY_MS + Math.random() * RETRY_MS);
    }
  }

  async #unlock(token: string): Promise<void> {
    try {
      if ((await readText(this.#path)) === token) {
        await rm(this.#path, { force: true });
      } else {
        console.error("[iphone-relay] The queue mutex was taken over while held; leaving the new owner's mutex.");
      }
    } catch (error) {
      console.error("[iphone-relay] Failed to unlock the queue mutex:", error);
    }
  }

  async #ensureHeld(token: string): Promise<void> {
    if ((await readText(this.#path)) !== token) {
      throw new RelayError("lock_io", "Lost the queue mutex while updating the queue (was the Mac asleep?). Retry.");
    }
  }

  async #breakIfAbandoned(): Promise<void> {
    const content = await readText(this.#path);
    if (content === null || !(await this.#isAbandoned(this.#path, content))) return;

    const grave = `${this.#path}.${randomUUID()}.broken`;
    try {
      await rename(this.#path, grave);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw ioError("break an abandoned queue mutex", error);
    }
    try {
      const moved = await readText(grave);
      if (moved === content && (await this.#isAbandoned(grave, moved))) {
        console.error("[iphone-relay] Removed an abandoned queue mutex.");
        return;
      }
      // Another process replaced the mutex between our read and the rename: put it back.
      await link(grave, this.#path).catch((error: unknown) => {
        console.error("[iphone-relay] Could not restore a live queue mutex:", error);
      });
    } finally {
      await rm(grave, { force: true });
    }
  }

  async #isAbandoned(path: string, content: string): Promise<boolean> {
    const ownerPid = Number.parseInt(content, 10);
    // An empty file is a mutex being written right now; only its age can make it abandoned.
    if (Number.isInteger(ownerPid) && ownerPid > 0 && !this.#isProcessAlive(ownerPid)) return true;
    try {
      return Date.now() - (await stat(path)).mtimeMs > STALE_MS;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw ioError("inspect the queue mutex", error);
    }
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw ioError("read the queue mutex", error);
  }
}

export function ioError(action: string, cause: unknown): RelayError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new RelayError("lock_io", `Could not ${action}: ${detail}`, { cause });
}

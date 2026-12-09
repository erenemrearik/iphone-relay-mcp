import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { errorCode, RelayError } from "../errors.ts";

const DEFAULT_MAX_OUTPUT_CHARS = 1024 * 1024;
/** A line longer than this is emitted in pieces, so output without newlines cannot grow memory. */
const MAX_LINE_CHARS = 64 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;

export interface ExecOptions {
  /** Hard limit for the whole command. The process group is killed when it expires. */
  readonly timeoutMs: number;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Per stream, in characters; only the most recent output is kept beyond this size. */
  readonly maxOutputChars?: number;
  /** Delay between SIGTERM and SIGKILL when stopping the process group. */
  readonly killGraceMs?: number;
  readonly onStdoutLine?: (line: string) => void;
  readonly onStderrLine?: (line: string) => void;
}

export interface ExecResult {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
}

/** Children still running, so a shutdown handler can stop them. */
const activeChildren = new Set<ChildProcess>();

/**
 * Runs a command without a shell. Arguments are passed as an array, so nothing in them is
 * interpreted. A non-zero exit code is returned, not thrown; only a failure to start throws.
 */
export function run(command: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    // Throwing inside the executor rejects the promise, so callers see one error path.
    validate(command, args, options);
    const started = Date.now();
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);

    const stdout = collectStream(child.stdout, options.maxOutputChars, options.onStdoutLine);
    const stderr = collectStream(child.stderr, options.maxOutputChars, options.onStderrLine);
    const stopper = createStopper(child, options);

    child.once("error", (error) => {
      // An error after a successful spawn would otherwise leave the process group running.
      killGroup(child, "SIGKILL");
      stopper.dispose();
      activeChildren.delete(child);
      reject(spawnError(command, error));
    });

    child.once("close", (exitCode, signal) => {
      stopper.dispose();
      activeChildren.delete(child);
      resolve({
        command,
        args,
        exitCode,
        signal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        stdoutTruncated: stdout.truncated(),
        stderrTruncated: stderr.truncated(),
        timedOut: stopper.reason() === "timeout",
        aborted: stopper.reason() === "abort",
        durationMs: Date.now() - started,
      });
    });
  });
}

const CHILD_POLL_MS = 25;

/** Resolves true once every child has exited, or false after `timeoutMs`. Used on shutdown. */
export async function waitForChildren(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (activeChildren.size > 0) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, CHILD_POLL_MS));
  }
  return true;
}

/** Stops every running child process group. Used on server shutdown. */
export function killAllActive(signal: NodeJS.Signals = "SIGTERM"): void {
  for (const child of activeChildren) {
    killGroup(child, signal);
  }
}

function validate(command: string, args: readonly string[], options: ExecOptions): void {
  if (command.trim() === "" || command.includes("\0")) {
    throw new RelayError("invalid_input", "Command must be a non-empty string without NUL bytes.");
  }
  if (args.some((arg) => arg.includes("\0"))) {
    throw new RelayError("invalid_input", "Command arguments must not contain NUL bytes.");
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RelayError("invalid_input", "timeoutMs must be a positive number.");
  }
  if (options.cwd !== undefined && !isDirectory(options.cwd)) {
    throw new RelayError("invalid_input", `Working directory does not exist: ${options.cwd}`);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function spawnError(command: string, error: Error): RelayError {
  if (errorCode(error) === "ENOENT") {
    return new RelayError(
      "command_not_found",
      `Command not found: ${command}. Install Xcode and its command line tools, then retry.`,
      { cause: error },
    );
  }
  return new RelayError("spawn_failed", `Could not start ${command}: ${error.message}`, { cause: error });
}

type StopReason = "timeout" | "abort" | null;

interface Stopper {
  reason(): StopReason;
  dispose(): void;
}

/** Owns the timeout and abort handling for one child process. */
function createStopper(child: ChildProcess, options: ExecOptions): Stopper {
  const graceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  let reason: StopReason = null;
  let killTimer: NodeJS.Timeout | undefined;

  const stop = (why: Exclude<StopReason, null>): void => {
    if (reason !== null) return;
    reason = why;
    killGroup(child, "SIGTERM");
    killTimer = setTimeout(() => killGroup(child, "SIGKILL"), graceMs);
    killTimer.unref();
  };

  const timeoutTimer = setTimeout(() => stop("timeout"), options.timeoutMs);
  const onAbort = (): void => stop("abort");
  if (options.signal?.aborted === true) {
    queueMicrotask(onAbort);
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }

  return {
    reason: () => reason,
    dispose: () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** The child was spawned detached, so it leads its own process group: kill the group. */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited; nothing left to stop.
    }
  }
}

interface StreamCollector {
  text(): string;
  truncated(): boolean;
}

function collectStream(
  stream: NodeJS.ReadableStream | null,
  maxChars: number | undefined,
  onLine: ((line: string) => void) | undefined,
): StreamCollector {
  const tail = createTailBuffer(maxChars ?? DEFAULT_MAX_OUTPUT_CHARS);
  const lines = onLine === undefined ? null : createLineSplitter(onLine);

  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    tail.push(chunk);
    lines?.push(chunk);
  });
  stream?.on("end", () => lines?.flush());

  return { text: tail.text, truncated: tail.truncated };
}

interface LineSplitter {
  push(chunk: string): void;
  flush(): void;
}

/** Splits a stream into lines without a trailing `\r`; a callback error is logged, never thrown. */
function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  let pending = "";
  const emit = (line: string): void => {
    try {
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    } catch (error) {
      console.error("[iphone-relay] A line handler failed:", error);
    }
  };

  return {
    push(chunk) {
      const parts = chunk.split("\n");
      const last = parts.pop() ?? "";
      if (parts.length > 0) {
        emit(pending + (parts[0] ?? ""));
        parts.slice(1).forEach(emit);
        pending = "";
      }
      pending += last;
      while (pending.length > MAX_LINE_CHARS) {
        emit(pending.slice(0, MAX_LINE_CHARS));
        pending = pending.slice(MAX_LINE_CHARS);
      }
    },
    flush() {
      if (pending !== "") emit(pending);
      pending = "";
    },
  };
}

interface TailBuffer {
  push(chunk: string): void;
  text(): string;
  truncated(): boolean;
}

/** Keeps at most `maxChars` of the most recent output. */
function createTailBuffer(maxChars: number): TailBuffer {
  let chunks: string[] = [];
  let size = 0;
  let wasTruncated = false;

  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      if (size <= maxChars) return;
      const joined = chunks.join("");
      chunks = [joined.slice(joined.length - maxChars)];
      size = maxChars;
      wasTruncated = true;
    },
    text: () => chunks.join(""),
    truncated: () => wasTruncated,
  };
}

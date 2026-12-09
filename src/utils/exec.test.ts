import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isRelayError } from "../errors.ts";
import { run } from "./exec.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(20);
  }
}

describe("run", () => {
  test("captures stdout and a zero exit code", async () => {
    const result = await run("/bin/echo", ["hello"], { timeoutMs: 5_000 });

    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "hello\n");
    assert.equal(result.timedOut, false);
  });

  test("returns a non-zero exit code instead of throwing", async () => {
    const result = await run("/bin/sh", ["-c", "echo oops >&2; exit 3"], { timeoutMs: 5_000 });

    assert.equal(result.exitCode, 3);
    assert.equal(result.stderr, "oops\n");
  });

  test("passes arguments literally without shell interpretation", async () => {
    const hostile = ["$(whoami)", "; rm -rf /", "`id`", "a b"];

    const result = await run("/bin/echo", hostile, { timeoutMs: 5_000 });

    assert.equal(result.stdout, `${hostile.join(" ")}\n`);
  });

  test("throws command_not_found for a missing binary", async () => {
    await assert.rejects(
      run("definitely-not-a-real-command-xyz", [], { timeoutMs: 5_000 }),
      (error: unknown) => isRelayError(error, "command_not_found"),
    );
  });

  test("rejects invalid input before spawning", async () => {
    await assert.rejects(run("", [], { timeoutMs: 1_000 }), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(run("/bin/echo", [], { timeoutMs: 0 }), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(
      run("/bin/echo", ["a\0b"], { timeoutMs: 1_000 }),
      (e: unknown) => isRelayError(e, "invalid_input"),
    );
  });

  test("kills the whole process group on timeout", async () => {
    const started = Date.now();
    let grandchildPid = 0;

    const result = await run("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], {
      timeoutMs: 1_500,
      killGraceMs: 200,
      onStdoutLine: (line) => {
        grandchildPid = Number(line);
      },
    });

    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 10_000, "should stop well before the child would finish");
    assert.ok(grandchildPid > 0, "grandchild pid was reported");
    await waitUntil(() => !isAlive(grandchildPid));
  });

  test("streams complete lines, including a final line without a newline", async () => {
    const lines: string[] = [];

    await run("/usr/bin/printf", ["one\\ntwo\\nthree"], {
      timeoutMs: 5_000,
      onStdoutLine: (line) => lines.push(line),
    });

    assert.deepEqual(lines, ["one", "two", "three"]);
  });

  test("keeps only the tail of oversized output", async () => {
    const result = await run(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(100000) + 'END')"],
      { timeoutMs: 10_000, maxOutputChars: 1_000 },
    );

    assert.equal(result.stdoutTruncated, true);
    assert.ok(result.stdout.length <= 1_000);
    assert.ok(result.stdout.endsWith("END"));
  });

  test("stops the process when the abort signal fires", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const result = await run("/bin/sleep", ["30"], { timeoutMs: 10_000, signal: controller.signal });

    assert.equal(result.aborted, true);
    assert.equal(result.timedOut, false);
  });

  test("stops at once when the signal is already aborted", async () => {
    const started = Date.now();

    const result = await run("/bin/sleep", ["30"], { timeoutMs: 10_000, signal: AbortSignal.abort() });

    assert.equal(result.aborted, true);
    assert.ok(Date.now() - started < 5_000);
  });

  test("rejects a working directory that does not exist", async () => {
    await assert.rejects(
      run("/bin/echo", ["x"], { timeoutMs: 1_000, cwd: "/definitely/not/a/dir" }),
      (e: unknown) => isRelayError(e, "invalid_input"),
    );
  });

  test("strips carriage returns and splits very long lines", async () => {
    const lines: string[] = [];

    await run(process.execPath, ["-e", "process.stdout.write('dos\\r\\n' + 'z'.repeat(70000))"], {
      timeoutMs: 10_000,
      onStdoutLine: (line) => lines.push(line),
    });

    assert.equal(lines[0], "dos");
    assert.equal(lines.slice(1).join("").length, 70_000);
    assert.ok(lines.slice(1).every((line) => line.length <= 64 * 1024));
  });

  test("survives a line handler that throws", async () => {
    const result = await run("/usr/bin/printf", ["a\\nb\\n"], {
      timeoutMs: 5_000,
      onStdoutLine: () => {
        throw new Error("handler bug");
      },
    });

    assert.equal(result.exitCode, 0);
  });
});

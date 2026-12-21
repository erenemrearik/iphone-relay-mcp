import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRelayError } from "../errors.ts";
import type { LockState } from "../types.ts";
import { LockManager, pruneStale, type LockManagerOptions } from "./lockManager.ts";

const FAST: LockManagerOptions = { pollMs: 10, heartbeatMs: 50 };

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(10);
  }
}

function lockState(partial: Partial<LockState>): LockState {
  return { version: 1, holder: null, queue: [], ...partial };
}

describe("LockManager", () => {
  let dir = "";
  const manager = (options: LockManagerOptions = {}): LockManager => new LockManager({ ...FAST, dir, ...options });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "iphone-relay-lock-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("acquires an idle device at once and goes idle again on release", async () => {
    const lock = await manager().acquire({ label: "MyApp" });

    const busy = await manager().status();
    assert.equal(busy.state, "busy");
    assert.equal(busy.holder?.label, "MyApp");
    assert.equal(busy.holder?.pid, process.pid);

    await lock.release();
    assert.equal((await manager().status()).state, "idle");
  });

  test("grants the device to waiters in FIFO order", async () => {
    const first = await manager().acquire({ label: "A" });
    const order: string[] = [];
    const waiters: Promise<void>[] = [];

    for (const label of ["B", "C", "D"]) {
      const queuedBefore = (await manager().status()).waiting.length;
      waiters.push(
        manager()
          .acquire({ label })
          .then(async (lock) => {
            order.push(label);
            await sleep(20);
            await lock.release();
          }),
      );
      await waitFor(async () => (await manager().status()).waiting.length === queuedBefore + 1);
    }

    assert.deepEqual((await manager().status()).waiting.map((w) => w.label), ["B", "C", "D"]);
    await first.release();
    await Promise.all(waiters);

    assert.deepEqual(order, ["B", "C", "D"]);
  });

  test("never lets two jobs hold the device at the same time", async () => {
    let active = 0;
    let maxActive = 0;

    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        manager()
          .acquire({ label: `job-${String(i)}` })
          .then(async (lock) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await sleep(5);
            active -= 1;
            await lock.release();
          }),
      ),
    );

    assert.equal(maxActive, 1);
    assert.equal((await manager().status()).state, "idle");
  });

  test("recovers a lock whose heartbeat is older than the stale timeout", async () => {
    const old = Date.now() - 10_000;
    const stale = { id: "ghost", pid: process.pid, label: "Ghost", enqueuedAt: old, heartbeatAt: old, acquiredAt: old };
    await writeFile(join(dir, "lock.json"), JSON.stringify(lockState({ holder: stale })));

    const lock = await manager({ staleMs: 1_000 }).acquire({ label: "Fresh", maxWaitMs: 2_000 });

    assert.equal((await manager().status()).holder?.label, "Fresh");
    await lock.release();
  });

  test("recovers a lock whose owner process is gone", async () => {
    const now = Date.now();
    const holder = { id: "dead", pid: 999_999, label: "Dead", enqueuedAt: now, heartbeatAt: now, acquiredAt: now };
    await writeFile(join(dir, "lock.json"), JSON.stringify(lockState({ holder })));

    const lock = await manager({ isProcessAlive: (pid) => pid !== 999_999 }).acquire({ label: "Next", maxWaitMs: 2_000 });

    await lock.release();
  });

  test("recovers after a real holder process is killed with SIGKILL", async () => {
    const modulePath = fileURLToPath(new URL("./lockManager.ts", import.meta.url));
    const script = [
      "const { LockManager } = await import(process.argv[1]);",
      "await new LockManager({ dir: process.argv[2], pollMs: 10 }).acquire({ label: 'Crashy' });",
      "process.stdout.write('held\\n');",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(modulePath).href, dir], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    await once(child.stdout, "data");
    assert.equal((await manager().status()).holder?.label, "Crashy");

    child.kill("SIGKILL");
    await once(child, "exit");
    const lock = await manager({ staleMs: 180_000 }).acquire({ label: "Survivor", maxWaitMs: 2_000 });

    assert.equal((await manager().status()).holder?.label, "Survivor");
    await lock.release();
  });

  test("times out with an actionable message and leaves the queue", async () => {
    const holder = await manager().acquire({ label: "LongBuild" });

    await assert.rejects(manager().acquire({ label: "Impatient", maxWaitMs: 100 }), (error: unknown) => {
      assert.ok(isRelayError(error, "lock_timeout"));
      assert.match(error.message, /LongBuild/);
      assert.match(error.message, /queue_status/);
      return true;
    });

    assert.equal((await manager().status()).waiting.length, 0);
    await holder.release();
  });

  test("stops waiting when aborted and leaves the queue", async () => {
    const holder = await manager().acquire({ label: "Busy" });
    const controller = new AbortController();
    const waiting = manager().acquire({ label: "Cancelled", signal: controller.signal });
    await waitFor(async () => (await manager().status()).waiting.length === 1);

    controller.abort();

    await assert.rejects(waiting, (error: unknown) => isRelayError(error, "lock_aborted"));
    assert.equal((await manager().status()).waiting.length, 0);
    await holder.release();
  });

  test("reports queue position while waiting", async () => {
    const holder = await manager().acquire({ label: "Holder" });
    const positions: number[] = [];
    const waiting = manager().acquire({ label: "Waiter", onWait: (info) => positions.push(info.ahead) });
    await waitFor(async () => positions.length > 0);

    await holder.release();
    await (await waiting).release();

    assert.equal(positions[0], 1);
  });

  test("moves a corrupt lock file aside and treats the device as idle", async () => {
    await writeFile(join(dir, "lock.json"), "{ not json");

    const lock = await manager().acquire({ label: "AfterCorruption", maxWaitMs: 2_000 });

    const saved: unknown = JSON.parse(await readFile(join(dir, "lock.json"), "utf8"));
    assert.equal((saved as LockState).holder?.label, "AfterCorruption");
    const kept = (await readdir(dir)).filter((name) => name.startsWith("lock.json.corrupt-"));
    assert.equal(kept.length, 1);
    assert.equal(await readFile(join(dir, kept[0] ?? ""), "utf8"), "{ not json");
    await lock.release();
  });

  test("aborts the holder's signal when another job takes the device", async () => {
    const lock = await manager().acquire({ label: "Sleepy" });
    const now = Date.now();
    const thief = { id: "thief", pid: process.pid, label: "Thief", enqueuedAt: now, heartbeatAt: now, acquiredAt: now };
    await writeFile(join(dir, "lock.json"), JSON.stringify(lockState({ holder: thief })));

    await waitFor(async () => lock.signal.aborted);

    assert.ok(isRelayError(lock.signal.reason, "lock_lost"));
    await lock.release();
    assert.equal((await manager().status()).holder?.label, "Thief", "releasing a lost lock leaves the new holder alone");
  });

  test("keeps a long hold alive past the stale timeout through heartbeats", async () => {
    const lock = await manager({ staleMs: 300, heartbeatMs: 50 }).acquire({ label: "LongHold" });

    await sleep(700);
    const waiter = manager({ staleMs: 300, heartbeatMs: 50 }).acquire({ label: "Waiter", maxWaitMs: 200 });

    await assert.rejects(waiter, (e: unknown) => isRelayError(e, "lock_timeout"));
    assert.equal(lock.signal.aborted, false);
    await lock.release();
  });

  test("release waits for a heartbeat already in flight instead of racing it", async () => {
    // Another live process holds the queue mutex, so a heartbeat blocks mid-update. When the
    // mutex frees up, either the heartbeat or the release may win it. If release won and did
    // not wait, the late heartbeat found the job gone and reported a lost lock. The race goes
    // either way, so try it several times.
    const mutexPath = join(dir, "lock.json.mutex");
    for (let round = 0; round < 8; round += 1) {
      const lock = await manager({ heartbeatMs: 20 }).acquire({ label: `Round ${String(round)}` });
      await writeFile(mutexPath, `${String(process.pid)} held-by-test`);
      await sleep(60);

      const releasing = lock.release();
      await sleep(15);
      await rm(mutexPath);
      await releasing;
      await sleep(60);

      assert.equal(lock.signal.aborted, false, `round ${String(round)} reported a lost lock after release`);
    }
  });

  test("breaks a queue mutex left by a dead process", async () => {
    await writeFile(join(dir, "lock.json.mutex"), "999999 dead-token");

    const lock = await manager({ isProcessAlive: (pid) => pid !== 999_999 }).acquire({ label: "AfterCrash", maxWaitMs: 2_000 });

    await lock.release();
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes("mutex")), []);
  });

  test("keeps jobs from separate processes mutually exclusive", async () => {
    const modulePath = pathToFileURL(fileURLToPath(new URL("./lockManager.ts", import.meta.url))).href;
    const logPath = join(dir, "events.log");
    const script = [
      "const { LockManager } = await import(process.argv[1]);",
      "const { appendFileSync } = await import('node:fs');",
      "const [dir, log, name] = process.argv.slice(2);",
      "const manager = new LockManager({ dir, pollMs: 5 });",
      "for (let i = 0; i < 3; i += 1) {",
      "  const lock = await manager.acquire({ label: name });",
      "  appendFileSync(log, `S ${name}\\n`);",
      "  await new Promise((done) => setTimeout(done, 15));",
      "  appendFileSync(log, `E ${name}\\n`);",
      "  await lock.release();",
      "}",
    ].join("\n");
    const children = ["p1", "p2", "p3"].map((name) =>
      spawn(process.execPath, ["--input-type=module", "-e", script, modulePath, dir, logPath, name], {
        stdio: ["ignore", "ignore", "inherit"],
      }),
    );

    const codes = await Promise.all(children.map(async (child) => (await once(child, "exit"))[0]));

    assert.deepEqual(codes, [0, 0, 0]);
    const events = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.equal(events.length, 18);
    for (let i = 0; i < events.length; i += 2) {
      assert.equal(events[i]?.replace("S ", "E "), events[i + 1], `job ${String(i / 2)} overlapped another`);
    }
  });

  test("release is idempotent and releaseAll frees held locks", async () => {
    const owner = manager();
    const lock = await owner.acquire({ label: "Twice" });

    await Promise.all([lock.release(), lock.release()]);
    await owner.acquire({ label: "Held" });
    await owner.releaseAll();

    assert.equal((await manager().status()).state, "idle");
  });

  test("keeps the whole queue inside a relocated IPHONE_RELAY_HOME", async () => {
    const home = join(dir, "Dış Disk", "relay home");
    const previous = process.env["IPHONE_RELAY_HOME"];
    process.env["IPHONE_RELAY_HOME"] = `${home}/`;
    try {
      const relocated = new LockManager(FAST);
      const lock = await relocated.acquire({ label: "Relocated" });
      assert.deepEqual(await readdir(home), ["lock.json"]);
      assert.equal((await relocated.status()).holder?.label, "Relocated");
      await lock.release();
    } finally {
      if (previous === undefined) delete process.env["IPHONE_RELAY_HOME"];
      else process.env["IPHONE_RELAY_HOME"] = previous;
    }
    assert.deepEqual(await readdir(dir), ["Dış Disk"]);
    assert.deepEqual(await readdir(home), ["lock.json"]);
  });

  test("rejects an empty label", async () => {
    await assert.rejects(manager().acquire({ label: "  " }), (e: unknown) => isRelayError(e, "invalid_input"));
  });
});

describe("pruneStale", () => {
  test("drops dead and silent waiters but keeps live ones in order", () => {
    const now = 100_000;
    const entry = (id: string, pid: number, heartbeatAt: number) => ({ id, pid, label: id, enqueuedAt: 0, heartbeatAt });
    const state = lockState({ queue: [entry("dead", 1, now), entry("silent", 2, 0), entry("live", 3, now)] });

    const pruned = pruneStale(state, { now, staleMs: 1_000, isProcessAlive: (pid) => pid !== 1 });

    assert.deepEqual(pruned.queue.map((e) => e.id), ["live"]);
  });

  test("returns the same object when nothing is stale", () => {
    const state = lockState({});

    assert.equal(pruneStale(state, { now: 0, staleMs: 1_000, isProcessAlive: () => true }), state);
  });
});

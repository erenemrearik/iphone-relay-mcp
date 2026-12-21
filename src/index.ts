#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { LockManager } from "./queue/lockManager.ts";
import { createLogServer, createServer } from "./server.ts";
import { createContext } from "./tools/context.ts";
import { killAllActive, waitForChildren } from "./utils/exec.ts";

/**
 * Entry point for `npx iphone-relay-mcp`. stdout carries MCP JSON-RPC only; every diagnostic goes
 * to stderr. On shutdown the running calls are cancelled and awaited, child processes are gone,
 * and only then is the device lock released, so no other agent can reach the iPhone while a
 * build or install from this process is still running.
 */

/** After this, shutdown stops waiting and exits; stale recovery frees anything left behind. */
const SHUTDOWN_GRACE_MS = 8_000;
const CHILD_EXIT_WAIT_MS = 1_000;

const log = (message: string): void => console.error(`[iphone-relay] ${message}`);
const describe = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

async function main(): Promise<void> {
  if (process.platform === "linux" || process.argv.includes("--logs-only")) {
    const mcp = createLogServer();
    process.once("SIGTERM", () => {
      process.exitCode = 143;
      void mcp.close();
    });
    await mcp.connect(new StdioServerTransport());
    log("Ready on stdio. Xcode log analysis only.");
    return;
  }
  if (process.platform !== "darwin") {
    log("Device tools require macOS and Xcode. Use --logs-only to analyze captured logs.");
    process.exit(1);
  }
  const lock = new LockManager();
  const stopping = new AbortController();
  const relay = createServer(createContext(lock), { shutdownSignal: stopping.signal });
  let closing = false;

  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (closing) {
      log(`Already shutting down (${reason}).`);
      return;
    }
    closing = true;
    log(`Shutting down: ${reason}.`);
    const force = setTimeout(() => {
      log("Cleanup took too long; exiting. Stale-lock recovery will free the device.");
      killAllActive("SIGKILL");
      process.exit(exitCode);
    }, SHUTDOWN_GRACE_MS);
    force.unref();
    // 1. Cancel running calls: their commands are stopped and their finally blocks release the lock.
    stopping.abort();
    await relay.drain();
    // 2. Make sure no child process outlives the lock.
    killAllActive("SIGKILL");
    if (!(await waitForChildren(CHILD_EXIT_WAIT_MS))) log("Some child processes did not exit.");
    // 3. Release anything still held (for example a waiter promoted during shutdown).
    await lock.releaseAll().catch((error: unknown) => log(`Could not release the device lock: ${describe(error)}`));
    await relay.mcp.close().catch((error: unknown) => log(`Could not close the server: ${describe(error)}`));
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown("SIGINT", 130));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 143));
  process.on("SIGHUP", () => void shutdown("SIGHUP", 129));
  process.stdin.once("end", () => void shutdown("client closed stdin", 0));
  process.stdout.on("error", () => void shutdown("stdout closed", 0));
  process.on("uncaughtException", (error) => {
    log(`Uncaught exception: ${describe(error)}`);
    void shutdown("uncaught exception", 1);
  });
  // A stray rejection is a bug to log, not a reason to kill another agent's running job.
  process.on("unhandledRejection", (reason) => log(`Unhandled rejection: ${describe(reason)}`));

  await relay.mcp.connect(new StdioServerTransport());
  log("Ready on stdio.");
}

main().catch((error: unknown) => {
  log(`Failed to start: ${describe(error)}`);
  process.exit(1);
});

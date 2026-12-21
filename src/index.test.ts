import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));

describe("server process over stdio", () => {
  let home = "";

  before(async () => {
    home = await mkdtemp(join(tmpdir(), "iphone-relay-home-"));
  });

  after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("speaks MCP on stdout and nothing else", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY],
      env: { PATH: process.env["PATH"] ?? "", IPHONE_RELAY_HOME: home },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    const protocolErrors: string[] = [];
    await client.connect(transport);
    // Any non-JSON byte on stdout surfaces here as a parse error.
    client.onerror = (error) => protocolErrors.push(String(error));

    const { tools } = await client.listTools();
    if (process.platform === "linux") {
      assert.deepEqual(tools.map((tool) => tool.name), ["analyze_xcode_log"]);
      const analysis = await client.callTool({ name: "analyze_xcode_log", arguments: { log: "error: broken" } });
      assert.match(JSON.stringify(analysis.content), /Diagnostics/);
      assert.deepEqual(protocolErrors, []);
      await client.close();
      return;
    }
    const status = await client.callTool({ name: "queue_status", arguments: {} });
    await client.callTool({ name: "list_devices", arguments: {} });

    assert.deepEqual(protocolErrors, []);
    assert.equal(tools.length, 5);
    assert.deepEqual(status.content, [{ type: "text", text: "Device idle. No jobs waiting." }]);
    await client.close();
  });

  test("exits on SIGTERM and when the client closes stdin", { timeout: 30_000 }, async () => {
    const run = (stop: (child: ReturnType<typeof spawn>) => void) =>
      new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, IPHONE_RELAY_HOME: home }, stdio: "pipe" });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
        // Wait for the ready line: earlier stderr (such as a Node warning) comes before the signal handlers.
        child.stderr.on("data", (chunk: Buffer) => {
          const before = stderr;
          stderr += chunk.toString();
          if (!before.includes("Ready on stdio") && stderr.includes("Ready on stdio")) stop(child);
        });
        child.on("close", (code) => resolve({ code, stdout }));
      });

    const terminated = await run((child) => child.kill("SIGTERM"));
    const closed = await run((child) => child.stdin?.end());

    assert.deepEqual(terminated, { code: 143, stdout: "" });
    assert.deepEqual(closed, { code: 0, stdout: "" });
  });
});

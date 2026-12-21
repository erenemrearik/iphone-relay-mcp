#!/usr/bin/env node
// Starts the server the way an MCP client does and checks the handshake over real stdio.
// Plain JavaScript so it runs on every supported Node version, without type stripping.
//
//   node scripts/smoke.mjs                                  # the built dist/index.js
//   node scripts/smoke.mjs npx -y --package=<tgz> iphone-relay-mcp   # a packed tarball
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const EXPECTED_TOOLS = ["deploy_and_verify", "get_device_logs", "list_devices", "queue_status", "test_on_device"];
const TIMEOUT_MS = 120_000;

const [command, ...args] = process.argv.length > 2 ? process.argv.slice(2) : [process.execPath, "dist/index.js"];
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
// A throwaway lock directory, so the smoke test never touches a real device queue.
const home = await mkdtemp(join(tmpdir(), "iphone-relay-smoke-"));
const timer = setTimeout(() => {
  console.error(`smoke: no answer within ${TIMEOUT_MS / 1000}s`);
  process.exit(1);
}, TIMEOUT_MS);

try {
  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env, IPHONE_RELAY_HOME: home },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => (stderr += chunk.toString()));
  const client = new Client({ name: "iphone-relay-smoke", version: "1.0.0" });
  const protocolErrors = [];
  await client.connect(transport);
  // Any non-JSON byte on stdout surfaces here as a parse error.
  client.onerror = (error) => protocolErrors.push(String(error));

  const server = client.getServerVersion();
  const { tools } = await client.listTools();
  if (process.platform === "linux" || args.includes("--logs-only")) {
    assert.deepEqual(tools.map((tool) => tool.name), ["analyze_xcode_log"]);
    const result = await client.callTool({
      name: "analyze_xcode_log",
      arguments: { log: "/src/App.swift:3:1: error: undefined name\n** BUILD FAILED **" },
    });
    assert.match(result.content[0]?.text ?? "", /Diagnostics \(compile\): 1 error/);
    await client.close();
  } else {
    const queue = await client.callTool({ name: "queue_status", arguments: {} });
    const devices = await client.callTool({ name: "list_devices", arguments: {} });
    await client.close();

    assert.deepEqual(tools.map((tool) => tool.name).sort(), EXPECTED_TOOLS);
    assert.match(queue.content[0]?.text ?? "", /^Device idle/);
    // CI runners have no iPhone and may lack a working CoreDevice service, so an error result is
    // fine here; what matters is that the tool answers with text and the protocol stays clean.
    assert.equal(devices.content[0]?.type, "text");
    console.error(`smoke: list_devices said: ${(devices.content[0]?.text ?? "").split("\n")[0]}`);
  }
  assert.equal(server?.name, "iphone-relay-mcp");
  assert.equal(server?.version, pkg.version);
  assert.deepEqual(protocolErrors, []);
  assert.match(stderr, /Ready on stdio/);

  console.error(`smoke: ok, ${server.name} ${server.version} on Node ${process.versions.node}, ${tools.length} tool(s)`);
} finally {
  clearTimeout(timer);
  await rm(home, { recursive: true, force: true });
}

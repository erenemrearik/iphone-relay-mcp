import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createLogServer } from "../server.ts";
import { analyzeBuildLog, logInput } from "./analyzeBuildLog.ts";

function analyze(log: string, maxDiagnostics = 10): string {
  const result = analyzeBuildLog(logInput.parse({ log, maxDiagnostics, projectDir: "/Users/dev/SampleApp" }));
  const first = result.content[0];
  assert.equal(first?.type, "text");
  return first.text;
}

test("captured Xcode logs retain locations, categories and actionable excerpts", () => {
  for (const [name, category] of Object.entries({
    compile: "compile", link: "link", signing: "signing", scheme: "config", destination: "device", package: "package",
  })) {
    const raw = readFileSync(new URL("../apple/__fixtures__/xcodebuild/" + name + "-failure.log", import.meta.url), "utf8");
    const text = analyze(raw, 1);
    assert.ok(text.includes("Diagnostics (" + category + ")"), text);
    assert.doesNotMatch(text, /list_devices|swift-frontend/);
    if (name === "compile") {
      assert.match(text, /SampleApp\/Other.swift:5:12/);
      assert.doesNotMatch(text, /\/Users\/dev/);
      assert.match(text, /2 more errors omitted/);
    }
  }
});

test("preserves explicit outcomes without echoing unrecognized log contents", () => {
  assert.match(analyze("** BUILD SUCCEEDED **\r\n"), /^\*\* BUILD SUCCEEDED/);
  assert.match(analyze("** BUILD FAILED **"), /BUILD FAILED/);
  assert.match(analyze("warning: foo"), /status unknown/);
  assert.doesNotMatch(analyze("TOKEN=secret\n** BUILD FAILED **"), /secret/);
  assert.match(analyze("error: " + "x".repeat(50000)), /clipped/);
  const long = Array.from({ length: 10 }, (_, i) => "error: " + String(i) + "x".repeat(4096)).join("\n");
  const capped = analyze(long);
  assert.match(capped, /characters omitted/);
  assert.ok(capped.length < 16050);
});

test("MCP tool surface is independent of devices and validates untrusted input", async (t) => {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createLogServer();
  const client = new Client({ name: "log-test", version: "1" });
  await server.connect(remote);
  await client.connect(local);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["analyze_xcode_log"]);
  assert.equal(tools[0]?.annotations?.readOnlyHint, true);
  const call = (args: Record<string, unknown>) => client.callTool({ name: "analyze_xcode_log", arguments: args });
  for (const args of [{}, { log: " " }, { log: "a".repeat(1048577) }, { log: "a", maxDiagnostics: 21 }, { log: "a", projectDir: ".." }]) {
    assert.equal((await call(args)).isError, true);
  }
  const line = "\x1b[31m/src/A.swift:3:1: error: missing symbol\x1b[0m\r\n";
  const result = await call({ log: line + line });
  assert.ok(!result.isError);
  assert.match(JSON.stringify(result.content), /1 error\./);
  assert.match(JSON.stringify(result.content), /\/src\/A.swift:3:1/);
});

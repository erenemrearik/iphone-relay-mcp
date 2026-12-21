import assert from "node:assert/strict";
import { describe, test } from "node:test";
// Both halves of the linked pair come from the client package, as the SDK requires.
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { QueueStatus } from "./types.ts";
import { createServer } from "./server.ts";
import type { ToolContext } from "./tools/context.ts";

const IDLE: QueueStatus = { state: "idle", holder: null, waiting: [] };
const PHONE = { name: "P", udid: "00008110-000A11112222801E", iosVersion: "26", deviceType: "iPhone", connectionType: "USB" as const, isLocked: false };

function fakeContext(): ToolContext {
  const notUsed = async (): Promise<never> => {
    throw new Error("not used in this test");
  };
  return {
    devices: {
      listDevices: async () => [],
      resolveDevice: async () => PHONE,
      installApp: notUsed,
      launchApp: notUsed,
      isProcessRunning: notUsed,
      screenshot: notUsed,
      captureConsole: notUsed,
      appearance: notUsed,
      setAppearance: notUsed,
      crashReportPaths: notUsed,
      latestCrashReport: notUsed,
    },
    builder: { build: notUsed },
    tester: { test: notUsed },
    lock: {
      acquire: async (options) => {
        options.onWait?.({ ahead: 1, status: IDLE });
        return { id: "1", label: options.label, waitedMs: 0, signal: new AbortController().signal, release: async () => undefined };
      },
      status: async () => IDLE,
    },
    shrink: notUsed,
    sleep: async () => undefined,
    log: () => undefined,
  };
}

async function connect(context: ToolContext = fakeContext(), shutdownSignal?: AbortSignal): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(context, shutdownSignal === undefined ? {} : { shutdownSignal }).mcp.connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const firstText = (result: object): string => {
  const content: unknown = "content" in result ? result.content : [];
  const parts = Array.isArray(content) ? (content as { type?: string; text?: string }[]) : [];
  return parts.find((part) => part.type === "text")?.text ?? "";
};

describe("MCP server", () => {
  test("exposes exactly the five tools with short descriptions and documented inputs", async () => {
    const client = await connect();

    const { tools } = await client.listTools();

    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["deploy_and_verify", "get_device_logs", "list_devices", "queue_status", "test_on_device"]);
    for (const tool of tools) {
      const sentences = (tool.description ?? "").split(/(?<=\.)\s+/).filter(Boolean);
      assert.ok(sentences.length <= 3, `${tool.name} description has ${String(sentences.length)} sentences`);
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [name, schema] of Object.entries(properties)) {
        assert.ok((schema.description ?? "") !== "", `${tool.name}.${name} has no description`);
      }
    }
    await client.close();
  });

  test("answers queue_status and list_devices over the protocol", async () => {
    const client = await connect();

    assert.equal(firstText(await client.callTool({ name: "queue_status", arguments: {} })), "Device idle. No jobs waiting.");
    assert.match(firstText(await client.callTool({ name: "list_devices", arguments: {} })), /^No iPhone connected\./);
    await client.close();
  });

  test("rejects a hostile bundle identifier before any handler runs", async () => {
    const client = await connect();

    const result = await client.callTool({
      name: "get_device_logs",
      arguments: { bundleId: "--help.x" },
    });

    assert.equal(result.isError, true);
    assert.match(firstText(result), /bundle identifier/);
    await client.close();
  });

  test("rejects a relative project path and an option-like scheme in the schema", async () => {
    const client = await connect();

    const result = await client.callTool({
      name: "deploy_and_verify",
      arguments: { projectPath: "relative/App.xcodeproj", scheme: "-quiet" },
    });

    assert.equal(result.isError, true);
    assert.match(firstText(result), /absolute path/);
    assert.match(firstText(result), /scheme name/);
    await client.close();
  });

  test("sends queue position as MCP progress notifications", async () => {
    const client = await connect();
    const messages: string[] = [];

    await client.callTool({ name: "get_device_logs", arguments: { bundleId: "dev.iphonerelay.SampleApp" } }, {
      onprogress: (progress) => messages.push(progress.message ?? ""),
    });

    assert.ok(messages.some((message) => /1 job ahead/.test(message)), JSON.stringify(messages));
    await client.close();
  });

  test("rejects schemes the device queue cannot show safely", async () => {
    const client = await connect();
    const project = "/tmp/App.xcodeproj";

    for (const scheme of ["s".repeat(121), "   ", "line\nbreak"]) {
      const result = await client.callTool({ name: "deploy_and_verify", arguments: { projectPath: project, scheme } });
      assert.equal(result.isError, true, JSON.stringify(scheme));
      assert.match(firstText(result), /Input validation error/);
    }
    await client.close();
  });

  test("on shutdown, cancels running calls, waits for them and refuses new ones", async () => {
    const shutdown = new AbortController();
    const released: string[] = [];
    let started: () => void = () => undefined;
    const building = new Promise<void>((resolve) => (started = resolve));
    const base = fakeContext();
    const context: ToolContext = {
      ...base,
      lock: {
        acquire: async (options) => ({ id: "1", label: options.label, waitedMs: 0, signal: new AbortController().signal, release: async () => void released.push("release") }),
        status: async () => IDLE,
      },
      builder: {
        build: ({ signal }) =>
          new Promise((_resolve, reject) => {
            started();
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const relay = createServer(context, { shutdownSignal: shutdown.signal });
    await relay.mcp.connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    const project = new URL("./apple/__fixtures__/SampleApp/SampleApp.xcodeproj", import.meta.url);

    const running = client.callTool({ name: "deploy_and_verify", arguments: { projectPath: decodeURIComponent(project.pathname), scheme: "SampleApp" } });
    await building;
    shutdown.abort();
    await relay.drain();
    const first = await running;
    const late = await client.callTool({ name: "queue_status", arguments: {} });

    assert.equal(first.isError, true);
    assert.match(firstText(first), /shutting down/);
    assert.deepEqual(released, ["release"]);
    assert.equal(late.isError, true);
    assert.match(firstText(late), /shutting down/);
    await client.close();
  });
});

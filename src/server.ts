import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { RelayError } from "./errors.ts";
import type { RequestContext, ToolContext } from "./tools/context.ts";
import { DEPLOY_DESCRIPTION, deployAndVerify, deployInputShape } from "./tools/deployAndVerify.ts";
import { getDeviceLogs, LOGS_DESCRIPTION, logsInputShape } from "./tools/getDeviceLogs.ts";
import { LIST_DESCRIPTION, listDevices } from "./tools/listDevices.ts";
import { QUEUE_DESCRIPTION, queueStatus } from "./tools/queueStatus.ts";
import { errorText, type ToolResult } from "./tools/result.ts";
import { linkSignals } from "./utils/signals.ts";

export const SERVER_NAME = "iphone-relay-mcp";

const INSTRUCTIONS =
  "Tools for a physical iPhone connected to this Mac. After changing app code, call deploy_and_verify " +
  "to build, install, launch and see the screen; call get_device_logs when the app crashes or misbehaves.";

const SHUTTING_DOWN = "The iphone-relay-mcp server is shutting down. Retry the request when it is back.";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Handler<A> = (input: A, request: RequestContext) => Promise<ToolResult>;

export interface ServerOptions {
  /** When it aborts, running calls are cancelled and new calls are refused. */
  readonly shutdownSignal?: AbortSignal;
}

export interface RelayServer {
  readonly mcp: McpServer;
  /** Resolves once every running tool call has finished (and released the device). */
  drain(): Promise<void>;
}

/** Registers the four tools. The context is injected so tests can run the server on fakes. */
export function createServer(context: ToolContext, options: ServerOptions = {}): RelayServer {
  const server = new McpServer({ name: SERVER_NAME, version: packageVersion() }, { instructions: INSTRUCTIONS });
  const stopping = new AbortController();
  options.shutdownSignal?.addEventListener("abort", () => stopping.abort(new RelayError("shutting_down", SHUTTING_DOWN)), { once: true });
  if (options.shutdownSignal?.aborted === true) stopping.abort(new RelayError("shutting_down", SHUTTING_DOWN));
  const running = new Set<Promise<ToolResult>>();

  const track =
    <A>(handler: Handler<A>) =>
    async (input: A, extra: Extra): Promise<ToolResult> => {
      if (stopping.signal.aborted) return errorText(SHUTTING_DOWN);
      const linked = linkSignals([extra.signal, stopping.signal]);
      const call = handler(input, requestOf(extra, linked.signal, context));
      running.add(call);
      try {
        return await call;
      } finally {
        running.delete(call);
        linked.dispose();
      }
    };
  const deploy = track(deployAndVerify(context));
  const logs = track(getDeviceLogs(context));
  const devices = track(listDevices(context));
  const queue = track(queueStatus(context));

  server.registerTool(
    "list_devices",
    { title: "List devices", description: LIST_DESCRIPTION, annotations: { readOnlyHint: true, openWorldHint: false } },
    (extra) => devices({}, extra),
  );
  server.registerTool(
    "deploy_and_verify",
    {
      title: "Deploy and verify",
      description: DEPLOY_DESCRIPTION,
      inputSchema: deployInputShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input, extra) => deploy(input, extra),
  );
  server.registerTool(
    "get_device_logs",
    {
      title: "Get device logs",
      description: LOGS_DESCRIPTION,
      inputSchema: logsInputShape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input, extra) => logs(input, extra),
  );
  server.registerTool(
    "queue_status",
    { title: "Queue status", description: QUEUE_DESCRIPTION, annotations: { readOnlyHint: true, openWorldHint: false } },
    (extra) => queue({}, extra),
  );
  return {
    mcp: server,
    drain: async () => {
      await Promise.allSettled([...running]);
    },
  };
}

/**
 * Progress goes to stderr for humans and, when the client asked for it with a progress token, to
 * the client as `notifications/progress` (some clients also extend their timeout on progress).
 */
function requestOf(extra: Extra, signal: AbortSignal, context: ToolContext): RequestContext {
  const token = extra._meta?.progressToken;
  let step = 0;
  return {
    signal,
    progress: (message) => {
      context.log(message);
      if (token === undefined) return;
      step += 1;
      extra
        .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: step, message } })
        .catch((error: unknown) => context.log(`Could not send progress: ${String(error)}`));
    },
  };
}

function packageVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return z.object({ version: z.string() }).parse(raw).version;
  } catch {
    return "0.0.0";
  }
}

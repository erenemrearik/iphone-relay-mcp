import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isRelayError } from "../errors.ts";
import type { ImagePayload } from "../types.ts";
import { clipText } from "../utils/text.ts";

/** Upper bound on the text of any tool result. */
const MAX_RESULT_CHARS = 16_000;

export type ToolResult = CallToolResult;

export function textResult(text: string, image?: ImagePayload): ToolResult {
  const content: ToolResult["content"] = [{ type: "text", text: clipText(text, MAX_RESULT_CHARS) }];
  if (image !== undefined) content.push({ type: "image", data: image.base64, mimeType: image.mimeType });
  return { content };
}

export function errorText(text: string): ToolResult {
  return { content: [{ type: "text", text: clipText(text, MAX_RESULT_CHARS) }], isError: true };
}

/**
 * Runs a handler and turns every failure into a tool result with `isError`. Known failures
 * already carry an actionable sentence; anything else is logged in full and reported briefly.
 */
export async function guard(log: (message: string) => void, task: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await task();
  } catch (error) {
    if (isRelayError(error)) {
      log(`${error.kind}: ${error.message}`);
      return errorText(error.message);
    }
    const detail = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
    log(`unexpected error: ${detail}`);
    const message = error instanceof Error ? error.message : String(error);
    return errorText(`Unexpected error: ${message}. The server log (stderr) has details.`);
  }
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

import type { RequestContext, ToolContext } from "./context.ts";
import { guard, textResult, type ToolResult } from "./result.ts";

export const QUEUE_DESCRIPTION =
  "Show which agent is using the iPhone right now, for how long, and who is waiting. " +
  "Read-only: it never waits for or takes the device.";

export function queueStatus(context: ToolContext) {
  return (_input: Record<string, never>, _request: RequestContext): Promise<ToolResult> =>
    guard(context.log, async () => {
      const status = await context.lock.status();
      const holder =
        status.holder === null
          ? "Device idle."
          : `Device busy: ${status.holder.label} (pid ${String(status.holder.pid)}) for ${secondsOf(status.holder.heldForMs)}.`;
      if (status.waiting.length === 0) return textResult(`${holder} No jobs waiting.`);
      const waiting = status.waiting.map(
        (job, index) => `${String(index + 1)}. ${job.label} (pid ${String(job.pid)}) for ${secondsOf(job.waitingForMs)}`,
      );
      return textResult([holder, `Waiting (${String(status.waiting.length)}):`, ...waiting].join("\n"));
    });
}

function secondsOf(ms: number): string {
  return `${String(Math.max(0, Math.round(ms / 1000)))}s`;
}

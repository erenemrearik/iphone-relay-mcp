import { z } from "zod";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { summarizeCrashReport } from "../apple/deviceLogs.ts";
import type { RequestContext, ToolContext } from "./context.ts";
import { withDevice } from "./deviceLock.ts";
import { guard, plural, textResult, type ToolResult } from "./result.ts";
import { bundleIdSchema, deviceIdSchema } from "./schemas.ts";

export const LOGS_DESCRIPTION =
  "Read an app's recent output on the iPhone: relaunch it with its console attached for a few seconds, " +
  "or summarize its newest crash report. " +
  "Use it when the app crashes or misbehaves after deploy_and_verify.";

export const logsInputShape = {
  bundleId: bundleIdSchema.describe("App bundle identifier, for example com.example.app."),
  deviceId: deviceIdSchema,
  source: z
    .enum(["console", "crash"])
    .default("console")
    .describe(
      'console: relaunch the app and capture print() output and fatal errors (default). crash: newest crash report only, no relaunch.',
    ),
  seconds: z.number().min(1).max(60).default(5).describe("Console capture length in seconds (default 5, max 60)."),
  lines: z.number().int().min(1).max(500).default(50).describe("Maximum console lines returned (default 50, max 500)."),
  processName: z
    .string()
    .regex(/^[^-/\0][^/\0]{0,254}$/)
    .optional()
    .describe("Executable name used to find crash reports. Default: the last part of bundleId."),
};

export type LogsInput = z.infer<z.ZodObject<typeof logsInputShape>>;

/** iOS writes a crash report a moment after the process dies; wait this long for it. */
const CRASH_REPORT_POLLS = 8;
const CRASH_REPORT_POLL_MS = 1_000;

const EMPTY_CONSOLE =
  "(no output. print() and fatal errors appear here; os_log and Logger messages do not.)";

export function getDeviceLogs(context: ToolContext) {
  return (input: LogsInput, request: RequestContext): Promise<ToolResult> =>
    guard(context.log, async () => {
      const device = await context.devices.resolveDevice(input.deviceId, { signal: request.signal });
      return withDevice(context, input.bundleId, request, async ({ signal }) => {
        const processName = input.processName ?? input.bundleId.split(".").at(-1) ?? input.bundleId;
        const text =
          input.source === "crash"
            ? await crashSection(context, device, processName, signal)
            : await consoleSection(context, input, device, processName, signal);
        return textResult(text);
      });
    });
}

async function consoleSection(
  context: ToolContext,
  input: LogsInput,
  device: DeviceSummary,
  processName: string,
  signal: AbortSignal,
): Promise<string> {
  // Reports that exist before the relaunch belong to earlier runs and must not be shown as this one.
  const before = await context.devices.crashReportPaths(device.udid, processName, { signal }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    context.log(`Could not list crash reports before the relaunch: ${String(error)}`);
    return new Set<string>();
  });
  const capture = await context.devices.captureConsole(device.udid, input.bundleId, {
    seconds: input.seconds,
    maxLines: input.lines,
    signal,
  });
  const lines = [
    `Console of ${input.bundleId} on "${device.name}" for ${String(input.seconds)}s (the app was relaunched):`,
    ...(capture.omitted > 0 ? [`... ${plural(capture.omitted, "earlier line")} omitted`] : []),
    ...(capture.lines.length > 0 ? capture.lines : [EMPTY_CONSOLE]),
  ];
  if (!capture.appExited) return lines.join("\n");
  const crash = await newCrashSection(context, device, processName, before, signal).catch((error: unknown) => {
    // A cancel or a lost device lock must fail the call, not read as "no crash report".
    if (signal.aborted) throw error;
    return `Crash report unavailable: ${error instanceof Error ? error.message : String(error)}`;
  });
  return [...lines, "", "The app exited during the capture.", crash].join("\n");
}

async function newCrashSection(
  context: ToolContext,
  device: DeviceSummary,
  processName: string,
  before: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<string> {
  for (let poll = 1; ; poll += 1) {
    const report = await context.devices.latestCrashReport(device.udid, processName, { signal, excluding: before });
    if (report !== null) return `${summarizeCrashReport(report.text)}\n(${report.path})`;
    if (poll >= CRASH_REPORT_POLLS) break;
    await context.sleep(CRASH_REPORT_POLL_MS, signal);
  }
  return (
    `No new crash report yet for "${processName}" (the process may have been killed rather than crashed). ` +
    'Call get_device_logs with source "crash" in a few seconds to check again.'
  );
}

async function crashSection(context: ToolContext, device: DeviceSummary, processName: string, signal: AbortSignal): Promise<string> {
  const report = await context.devices.latestCrashReport(device.udid, processName, { signal });
  if (report === null) return `No crash report for "${processName}" on "${device.name}".`;
  return `${summarizeCrashReport(report.text)}\n(${report.path})`;
}

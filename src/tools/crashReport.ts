import type { DeviceSummary } from "../apple/devicectl.ts";
import { summarizeCrashReport } from "../apple/deviceLogs.ts";
import type { ToolContext } from "./context.ts";

/** iOS writes a crash report a moment after the process dies; wait this long for it. */
const CRASH_REPORT_POLLS = 8;
const CRASH_REPORT_POLL_MS = 1_000;

/**
 * Paths of the app's crash reports before a launch, so a later lookup shows only this run's
 * report. A listing failure is logged and treated as "none"; a cancel still fails the call.
 */
export async function crashReportsBefore(
  context: ToolContext,
  device: DeviceSummary,
  processName: string,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  return context.devices.crashReportPaths(device.udid, processName, { signal }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    context.log(`Could not list crash reports before the relaunch: ${String(error)}`);
    return new Set<string>();
  });
}

/** Summary of the first crash report not in `before`, polling while iOS writes it. Never throws unless cancelled. */
export async function newCrashSection(
  context: ToolContext,
  device: DeviceSummary,
  processName: string,
  before: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<string> {
  try {
    for (let poll = 1; ; poll += 1) {
      const report = await context.devices.latestCrashReport(device.udid, processName, { signal, excluding: before });
      if (report !== null) return `${summarizeCrashReport(report.text)}\n(${report.path})`;
      if (poll >= CRASH_REPORT_POLLS) break;
      await context.sleep(CRASH_REPORT_POLL_MS, signal);
    }
  } catch (error) {
    // A cancel or a lost device lock must fail the call, not read as "no crash report".
    if (signal.aborted) throw error;
    return `Crash report unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  return (
    `No new crash report yet for "${processName}" (the process may have been killed rather than crashed). ` +
    'Call get_device_logs with source "crash" in a few seconds to check again.'
  );
}

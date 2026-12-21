import { z } from "zod";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { formatTrimmedLog } from "../apple/logTrimmer.ts";
import { formatFailures, type TestReport } from "../apple/testResults.ts";
import { TEST_IDENTIFIER, type TestOutcome } from "../apple/xcodeTest.ts";
import { resolveProject } from "../apple/xcodebuild.ts";
import { RelayError } from "../errors.ts";
import type { RequestContext, ToolContext } from "./context.ts";
import { withDevice } from "./deviceLock.ts";
import { errorText, guard, plural, seconds, textResult, type ToolResult } from "./result.ts";
import { deviceIdSchema, projectPathSchema, schemeSchema } from "./schemas.ts";

export const TEST_DESCRIPTION =
  "Build an Xcode scheme's tests and run them on a connected iPhone. " +
  "Returns the counts and only the failing tests, each with its message and source line, or the compiler errors if the build fails. " +
  "Waits in line if another agent is using the device.";

export const testInputShape = {
  projectPath: projectPathSchema,
  scheme: schemeSchema.describe("Xcode scheme with a test target."),
  deviceId: deviceIdSchema,
  onlyTesting: z
    .array(z.string().regex(TEST_IDENTIFIER, "Expected Target, Target/Class or Target/Class/test."))
    .max(50)
    .optional()
    .describe('Run only these tests, for example ["AppTests/LoginTests/testEmpty"]. Default: all.'),
  timeoutMinutes: z.number().min(1).max(60).default(15).describe("Limit for build and tests together (default 15, max 60)."),
};

export type TestInput = z.infer<z.ZodObject<typeof testInputShape>>;

const NO_TEST_ACTION = /is not currently configured for the test action/;

export function testOnDevice(context: ToolContext) {
  return (input: TestInput, request: RequestContext): Promise<ToolResult> =>
    guard(context.log, async () => {
      await resolveProject(input.projectPath);
      const device = await unlockedDevice(context, input.deviceId, request.signal);
      return withDevice(context, input.scheme, request, async ({ signal, waitedMs }) => {
        // The phone may have locked itself while this call waited in line.
        if (waitedMs >= 1000) await unlockedDevice(context, device.udid, signal);
        request.progress?.(`Testing ${input.scheme} on "${device.name}".`);
        const outcome = await context.tester.test({
          projectPath: input.projectPath,
          scheme: input.scheme,
          udid: device.udid,
          timeoutMs: input.timeoutMinutes * 60_000,
          signal,
          ...(input.onlyTesting === undefined ? {} : { onlyTesting: input.onlyTesting }),
        });
        return describeOutcome(input, device, outcome);
      });
    });
}

/** xcodebuild waits for a locked phone until it times out, so say so at once. */
async function unlockedDevice(context: ToolContext, deviceId: string | undefined, signal: AbortSignal): Promise<DeviceSummary> {
  const device = await context.devices.resolveDevice(deviceId, { signal });
  if (device.isLocked === true) throw new RelayError("device_locked", "Device locked. Unlock your iPhone and retry.");
  return device;
}

function describeOutcome(input: TestInput, device: DeviceSummary, outcome: TestOutcome): ToolResult {
  const { report, log } = outcome;
  if (outcome.timedOut) {
    return errorText(
      `Tests of ${input.scheme} timed out after ${seconds(outcome.durationMs)}. Keep the iPhone unlocked, pass onlyTesting to run fewer tests, or raise timeoutMinutes.`,
    );
  }
  if (report === null || report.passed + report.failed + report.skipped + report.failures.length === 0) {
    if (outcome.succeeded) return errorText(noTestsText(input));
    const lines = [...log.diagnostics.map((d) => d.message), ...log.tail];
    if (lines.some((line) => NO_TEST_ACTION.test(line))) {
      return errorText(`Scheme ${input.scheme} has no tests to run. Add a test target to it in Xcode (Product > Scheme > Edit Scheme > Test) or pass another scheme.`);
    }
    return errorText(formatTrimmedLog(log));
  }
  const where = `on "${device.name}" (iOS ${device.iosVersion}) in ${seconds(outcome.durationMs)}, build included`;
  if (outcome.succeeded) return textResult(`Tests passed ${where}: ${counts(report)}.`);
  if (report.failures.length === 0) {
    return errorText([`xcodebuild reported a failure ${where}, but no test failed: ${counts(report)}.`, "", formatTrimmedLog(log)].join("\n"));
  }
  return errorText([`Tests failed ${where}: ${counts(report)}.`, "", formatFailures(report, outcome.projectDir), ...crashHint(report)].join("\n"));
}

function noTestsText(input: TestInput): string {
  return input.onlyTesting === undefined
    ? `Scheme ${input.scheme} built, but it contains no tests.`
    : "No test matched onlyTesting. Swift Testing functions need their parentheses, for example AppTests/adds().";
}

function counts(report: TestReport): string {
  return [
    ...(report.failed > 0 ? [`${String(report.failed)} failed`] : []),
    `${String(report.passed)} passed`,
    ...(report.skipped > 0 ? [`${String(report.skipped)} skipped`] : []),
  ].join(", ");
}

function crashHint(report: TestReport): string[] {
  const crash = report.failures.find((failure) => failure.message.startsWith("Crash: "));
  if (crash === undefined) return [];
  const who = crash.tests.length === 1 ? "This test was" : `These ${plural(crash.tests.length, "test")} were`;
  return ["", `${who} running when the process crashed. Call get_device_logs with source "crash" to see where.`];
}

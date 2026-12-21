import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { TEXT_SIZES } from "../apple/appearance.ts";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { formatTrimmedLog } from "../apple/logTrimmer.ts";
import { resolveProject, type BuiltApp } from "../apple/xcodebuild.ts";
import { RelayError } from "../errors.ts";
import type { ImagePayload } from "../types.ts";
import { withAppearance } from "./appearance.ts";
import type { RequestContext, ToolContext } from "./context.ts";
import { crashReportsBefore, newCrashSection } from "./crashReport.ts";
import { withDevice, type HeldDevice } from "./deviceLock.ts";
import { errorText, guard, seconds, textResult, type ToolResult } from "./result.ts";
import { bundleIdSchema, deviceIdSchema, launchInputShape, launchOptions, projectPathSchema, schemeSchema } from "./schemas.ts";

export const DEPLOY_DESCRIPTION =
  "Build an Xcode scheme, install it on a connected iPhone, launch it and return a screenshot, " +
  "or the crash report if the app stops right after launch. " +
  "Waits in line if another agent is using the device. " +
  "When the build fails it returns only the compiler errors.";

export const deployInputShape = {
  projectPath: projectPathSchema,
  scheme: schemeSchema.describe("Xcode scheme that builds the iOS app."),
  bundleId: bundleIdSchema.optional().describe("App bundle identifier. Default: read from the build settings."),
  deviceId: deviceIdSchema,
  waitSeconds: z
    .number()
    .min(0)
    .max(30)
    .default(3)
    .describe("Seconds to wait after launch before the screenshot (default 3, max 30)."),
  takeScreenshot: z.boolean().default(true).describe("Return a 512 px wide JPEG of the screen (default true)."),
  appearance: z.enum(["light", "dark"]).optional().describe("Take the screenshot in this mode, then restore the iPhone's own."),
  textSize: z
    .enum(TEXT_SIZES)
    .optional()
    .describe("Take the screenshot at this Dynamic Type size (iOS default: large), then restore the iPhone's own."),
  ...launchInputShape,
};

export type DeployInput = z.infer<z.ZodObject<typeof deployInputShape>>;

interface Timings {
  readonly buildMs: number;
  readonly installMs: number;
  readonly launchMs: number;
}

export function deployAndVerify(context: ToolContext) {
  return (input: DeployInput, request: RequestContext): Promise<ToolResult> =>
    guard(context.log, async () => {
      // Fail on a wrong path or device before queueing for the device, not after waiting in line.
      await resolveProject(input.projectPath);
      const device = await context.devices.resolveDevice(input.deviceId, { signal: request.signal });
      return withDevice(context, input.scheme, request, (held) => deploy(context, input, device, request, held));
    });
}

async function deploy(
  context: ToolContext,
  input: DeployInput,
  device: DeviceSummary,
  request: RequestContext,
  held: HeldDevice,
): Promise<ToolResult> {
  const { signal } = held;
  request.progress?.(`Building ${input.scheme} for "${device.name}".`);
  const build = await context.builder.build({ projectPath: input.projectPath, scheme: input.scheme, udid: device.udid, signal });
  if (!build.ok) {
    return errorText(build.timedOut ? `Build timed out after ${seconds(build.durationMs)}.\n${formatTrimmedLog(build.log)}` : formatTrimmedLog(build.log));
  }
  const bundleId = input.bundleId ?? build.app.bundleId;
  if (bundleId === null) {
    throw new RelayError("app_not_found", "The build settings do not name a bundle identifier. Pass bundleId and retry.");
  }

  request.progress?.(`Installing on "${device.name}".`);
  const install = await timed(() => context.devices.installApp(device.udid, build.app.appPath, { signal }));
  const details = { buildMs: build.durationMs, installMs: install.ms, waitedMs: held.waitedMs };
  return withAppearance(context, device, input, signal, () => launchAndCheck(context, input, device, build.app, bundleId, details, signal));
}

async function launchAndCheck(
  context: ToolContext,
  input: DeployInput,
  device: DeviceSummary,
  app: BuiltApp,
  bundleId: string,
  before: Omit<Timings, "launchMs"> & { readonly waitedMs: number },
  signal: AbortSignal,
): Promise<ToolResult> {
  // Reports from earlier runs must not be shown as this launch's crash.
  const processName = app.executableName ?? bundleId.split(".").at(-1) ?? bundleId;
  const reports = await crashReportsBefore(context, device, processName, signal);
  const launch = await timed(() => context.devices.launchApp(device.udid, bundleId, { signal, launch: launchOptions(input) }));
  if (input.waitSeconds > 0) await context.sleep(input.waitSeconds * 1000, signal);

  const details = [stepsLine(input, { ...before, launchMs: launch.ms }), ...lookLine(input), ...queueLine(before.waitedMs)];
  const running = launch.value === null ? null : await stillRunning(context, device, launch.value, signal);
  if (running === false) {
    const crash = await newCrashSection(context, device, processName, reports, signal);
    const when = input.waitSeconds > 0 ? `within ${String(input.waitSeconds)}s of launch` : "right after launch";
    return errorText([`${input.scheme} stopped running ${when} on "${device.name}" (${deviceTraits(device)}).`, ...details, "", crash].join("\n"));
  }

  const image = input.takeScreenshot ? await capture(context, device, signal) : undefined;
  const notes = [
    ...(input.bundleId !== undefined && app.bundleId !== null && app.bundleId !== input.bundleId
      ? [`Note: the built app's bundle identifier is ${app.bundleId}.`]
      : []),
    ...(running === null ? ["Note: could not confirm that the app is still running."] : []),
  ];
  return textResult([`Deployed ${input.scheme} to "${device.name}" (${deviceTraits(device)}).`, ...details, ...notes].join("\n"), image);
}

/**
 * A failed check is logged and returns null (unconfirmed), never a crash:
 * only a confirmed exit is reported as one, and the result notes the gap.
 */
async function stillRunning(context: ToolContext, device: DeviceSummary, pid: number, signal: AbortSignal): Promise<boolean | null> {
  try {
    return await context.devices.isProcessRunning(device.udid, pid, { signal });
  } catch (error) {
    if (signal.aborted) throw error;
    context.log(`Could not check whether the app is still running: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function stepsLine(input: DeployInput, timings: Timings): string {
  return [
    `Build ${seconds(timings.buildMs)}`,
    `install ${seconds(timings.installMs)}`,
    `launch ${seconds(timings.launchMs)}`,
    `waited ${String(input.waitSeconds)}s`,
  ].join(" · ");
}

function lookLine(input: DeployInput): string[] {
  const look = [
    ...(input.appearance === undefined ? [] : [`${input.appearance} mode`]),
    ...(input.textSize === undefined ? [] : [`text size ${input.textSize}`]),
  ];
  return look.length === 0 ? [] : [`Shown in ${look.join(", ")}, for this run only.`];
}

function queueLine(waitedMs: number): string[] {
  return waitedMs >= 1000 ? [`Waited ${String(Math.round(waitedMs / 1000))}s in the device queue.`] : [];
}

function deviceTraits(device: DeviceSummary): string {
  return [`iOS ${device.iosVersion}`, ...(device.connectionType === "unknown" ? [] : [device.connectionType])].join(", ");
}

async function capture(context: ToolContext, device: DeviceSummary, signal: AbortSignal): Promise<ImagePayload> {
  const dir = await mkdtemp(join(tmpdir(), "iphone-relay-"));
  try {
    const png = join(dir, "screen.png");
    await context.devices.screenshot(device.udid, png, { signal });
    return await context.shrink(png);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function timed<T>(step: () => Promise<T>): Promise<{ readonly value: T; readonly ms: number }> {
  const started = Date.now();
  const value = await step();
  return { value, ms: Date.now() - started };
}

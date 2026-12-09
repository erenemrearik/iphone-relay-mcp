import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { formatTrimmedLog } from "../apple/logTrimmer.ts";
import { resolveProject } from "../apple/xcodebuild.ts";
import { RelayError } from "../errors.ts";
import type { ImagePayload } from "../types.ts";
import type { RequestContext, ToolContext } from "./context.ts";
import { withDevice, type HeldDevice } from "./deviceLock.ts";
import { errorText, guard, seconds, textResult, type ToolResult } from "./result.ts";
import { bundleIdSchema, deviceIdSchema } from "./schemas.ts";

export const DEPLOY_DESCRIPTION =
  "Build an Xcode scheme, install it on a connected iPhone, launch it and return a screenshot. " +
  "Waits in line if another agent is using the device. " +
  "When the build fails it returns only the compiler errors.";

export const deployInputShape = {
  projectPath: z
    .string()
    .max(1024)
    .regex(/^\/[^\x00-\x1f\x7f]*\.(?:xcodeproj|xcworkspace)\/?$/, "Expected an absolute path ending in .xcodeproj or .xcworkspace.")
    .describe("Absolute path to the .xcodeproj or .xcworkspace."),
  // 120 is the device queue's label limit; the scheme is shown to other agents in queue_status.
  scheme: z
    .string()
    .trim()
    .regex(/^[^-\s\x00-\x1f\x7f][^\x00-\x1f\x7f]{0,119}$/, "Expected a scheme name of 1 to 120 characters that does not start with \"-\".")
    .describe("Xcode scheme that builds the iOS app."),
  bundleId: bundleIdSchema.optional().describe("App bundle identifier. Default: read from the build settings."),
  deviceId: deviceIdSchema,
  waitSeconds: z
    .number()
    .min(0)
    .max(30)
    .default(3)
    .describe("Seconds to wait after launch before the screenshot (default 3, max 30)."),
  takeScreenshot: z.boolean().default(true).describe("Return a 512 px wide JPEG of the screen (default true)."),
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
  const installMs = await timed(() => context.devices.installApp(device.udid, build.app.appPath, { signal }));
  const launchMs = await timed(() => context.devices.launchApp(device.udid, bundleId, { signal }));
  if (input.waitSeconds > 0) await context.sleep(input.waitSeconds * 1000, signal);
  const image = input.takeScreenshot ? await capture(context, device, signal) : undefined;

  const timings = { buildMs: build.durationMs, installMs, launchMs };
  const notes = input.bundleId !== undefined && build.app.bundleId !== null && build.app.bundleId !== input.bundleId
    ? [`Note: the built app's bundle identifier is ${build.app.bundleId}.`]
    : [];
  return textResult([...summary(input, device, timings, held.waitedMs), ...notes].join("\n"), image);
}

function summary(input: DeployInput, device: DeviceSummary, timings: Timings, waitedMs: number): string[] {
  const steps = [
    `Build ${seconds(timings.buildMs)}`,
    `install ${seconds(timings.installMs)}`,
    `launch ${seconds(timings.launchMs)}`,
    `waited ${String(input.waitSeconds)}s`,
  ];
  return [
    `Deployed ${input.scheme} to "${device.name}" (${deviceTraits(device)}).`,
    steps.join(" · "),
    ...(waitedMs >= 1000 ? [`Waited ${String(Math.round(waitedMs / 1000))}s in the device queue.`] : []),
  ];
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

async function timed(step: () => Promise<unknown>): Promise<number> {
  const started = Date.now();
  await step();
  return Date.now() - started;
}

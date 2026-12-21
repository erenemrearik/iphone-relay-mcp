import { z } from "zod";
import {
  ENVIRONMENT_NAME,
  MAX_LAUNCH_VALUE_CHARS,
  MAX_LAUNCH_VALUES,
  NO_NUL,
  OPEN_URL,
  type LaunchOptions,
} from "../apple/launchOptions.ts";

/** Same rule as `assertBundleId` in devicectl.ts: reverse-DNS, no segment starting with "-". */
export const bundleIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*)+$/, "Expected a bundle identifier such as com.example.app.");

/** Control characters would end up in lock.json and in other agents' queue_status output. */
export const NO_CONTROL_CHARACTERS = /^[^\x00-\x1f\x7f]*$/;

export const deviceIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(NO_CONTROL_CHARACTERS, "Expected a device id without control characters.")
  .optional()
  .describe("Device UDID or exact name from list_devices. Default: the first connected iPhone.");

const launchValue = z.string().max(MAX_LAUNCH_VALUE_CHARS).regex(NO_NUL);

/** Shared by every tool that launches the app. */
export const launchInputShape = {
  launchArguments: z
    .array(launchValue)
    .max(MAX_LAUNCH_VALUES)
    .optional()
    .describe('Arguments passed to the app, for example ["-AppleLanguages", "(tr)"].'),
  environment: z
    .record(z.string().regex(ENVIRONMENT_NAME), launchValue)
    .refine((values) => Object.keys(values).length <= MAX_LAUNCH_VALUES, `At most ${String(MAX_LAUNCH_VALUES)} variables.`)
    .optional()
    .describe("Environment variables for the app."),
  openUrl: z
    .string()
    .max(MAX_LAUNCH_VALUE_CHARS)
    .regex(OPEN_URL, "Expected a full URL such as myapp://item/42.")
    .optional()
    .describe("Deep link the app opens at launch, for example myapp://item/42."),
};

export function launchOptions(input: z.infer<z.ZodObject<typeof launchInputShape>>): LaunchOptions {
  return {
    ...(input.launchArguments === undefined ? {} : { arguments: input.launchArguments }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.openUrl === undefined ? {} : { openUrl: input.openUrl }),
  };
}

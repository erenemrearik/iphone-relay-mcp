import { z } from "zod";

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

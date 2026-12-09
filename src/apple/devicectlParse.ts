import { z } from "zod";
import { RelayError } from "../errors.ts";

/**
 * Pure parsing of `xcrun devicectl ... --json-output` documents. Field locations are documented
 * in .claude/skills/apple-cli-wrapper/SKILL.md and covered by fixtures in __fixtures__/devicectl.
 */

export interface DeviceSummary {
  readonly name: string;
  readonly udid: string;
  readonly iosVersion: string;
  readonly deviceType: string;
  readonly connectionType: "USB" | "Wi-Fi" | "unknown";
  /** null when the device did not report a lock state. */
  readonly isLocked: boolean | null;
}

const envelopeSchema = z.object({
  info: z.object({ outcome: z.string() }).passthrough(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number().optional(),
      domain: z.string().optional(),
      userInfo: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough()
    .optional(),
});

const deviceSchema = z.object({
  identifier: z.string().optional(),
  connectionProperties: z
    .object({
      pairingState: z.string().optional(),
      transportType: z.string().optional(),
      tunnelState: z.string().optional(),
    })
    .passthrough()
    .default({}),
  deviceProperties: z
    .object({ name: z.string().optional(), osVersionNumber: z.string().optional() })
    .passthrough()
    .default({}),
  hardwareProperties: z
    .object({
      deviceType: z.string().optional(),
      platform: z.string().optional(),
      reality: z.string().optional(),
      udid: z.string().optional(),
    })
    .passthrough()
    .default({}),
});

type RawDevice = z.infer<typeof deviceSchema>;

const DEVICE_NOT_FOUND = 1000;
const CAPABILITY_UNSUPPORTED = 1001;

/** Returns `result` of a successful document, or throws an actionable RelayError. */
export function unwrapResult(document: unknown, step: string): unknown {
  const parsed = envelopeSchema.safeParse(document);
  if (!parsed.success) {
    throw new RelayError("device_command_failed", `${step} returned output this version of iphone-relay-mcp cannot read.`);
  }
  if (parsed.data.info.outcome === "success") return parsed.data.result;
  const error = parsed.data.error;
  throw mapDeviceError(error?.code, describe(error?.userInfo), step);
}

/** Maps a CoreDevice error to a message that tells the agent what to do next. */
export function mapDeviceError(code: number | undefined, description: string, step: string): RelayError {
  if (code === DEVICE_NOT_FOUND) {
    return new RelayError(
      "device_not_found",
      "iPhone not found. Connect it by USB or pair it over Wi-Fi in Xcode, then call list_devices.",
    );
  }
  if (/locked/i.test(description)) {
    return new RelayError("device_locked", "Device locked. Unlock your iPhone and retry.");
  }
  if (/developer mode/i.test(description)) {
    return new RelayError(
      "device_unsupported",
      "Developer Mode is off. Enable it in Settings > Privacy & Security > Developer Mode, then retry.",
    );
  }
  if (code === CAPABILITY_UNSUPPORTED) {
    return new RelayError("device_unsupported", `${step} is not supported by this device: ${description}`);
  }
  return new RelayError("device_command_failed", `${step} failed: ${description || "unknown devicectl error"}`);
}

/**
 * Physical, paired iPhones and iPads. Xcode 27 also lists simulators, which are dropped unless
 * `includeSimulators` is set (only the opt-in integration test does that).
 */
export function parsePhysicalDevices(result: unknown, options: { readonly includeSimulators?: boolean } = {}): DeviceSummary[] {
  const devices = z.object({ devices: z.array(z.unknown()) }).safeParse(result);
  if (!devices.success) return [];
  return devices.data.devices
    .map((raw) => deviceSchema.safeParse(raw))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data)
    .filter((device) => isUsableDevice(device, options.includeSimulators === true))
    .map(toSummary);
}

function isUsableDevice(device: RawDevice, includeSimulators: boolean): boolean {
  const hardware = device.hardwareProperties;
  return (
    hardware.platform === "iOS" &&
    (hardware.reality === "physical" || (includeSimulators && hardware.reality === "simulated")) &&
    device.connectionProperties.pairingState === "paired" &&
    typeof hardware.udid === "string"
  );
}

function toSummary(device: RawDevice): DeviceSummary {
  return {
    name: device.deviceProperties.name ?? "Unnamed device",
    udid: device.hardwareProperties.udid ?? "",
    iosVersion: device.deviceProperties.osVersionNumber ?? "unknown",
    deviceType: device.hardwareProperties.deviceType ?? "unknown",
    connectionType: connectionTypeOf(device.connectionProperties.transportType),
    isLocked: null,
  };
}

/** `wired` and `localNetwork` are unverified on a real device; anything else is "unknown". */
export function connectionTypeOf(transportType: string | undefined): DeviceSummary["connectionType"] {
  if (transportType === "wired") return "USB";
  if (transportType === "localNetwork") return "Wi-Fi";
  return "unknown";
}

/**
 * Keys that state whether the device is locked right now, most explicit first. The lock state
 * document of a physical device has not been captured yet, so only exact names are trusted:
 * `unlockedSinceBoot` contains "locked" but says nothing about the current state.
 */
const LOCK_KEYS: readonly string[] = ["isLocked", "locked", "deviceIsLocked", "passcodeRequired"];

export function parseLockState(result: unknown): boolean | null {
  const found = new Map<string, boolean>();
  collectBooleans(result, found);
  for (const key of LOCK_KEYS) {
    const value = found.get(key);
    if (value !== undefined) return value;
  }
  return null;
}

function collectBooleans(value: unknown, found: Map<string, boolean>, depth = 0): void {
  if (typeof value !== "object" || value === null || depth > 6) return;
  for (const [key, nested] of Object.entries(value)) {
    if (typeof nested === "boolean") {
      if (!found.has(key)) found.set(key, nested);
    } else {
      collectBooleans(nested, found, depth + 1);
    }
  }
}

export function parseLaunchedPid(result: unknown): number | null {
  const parsed = z.object({ process: z.object({ processIdentifier: z.number() }) }).safeParse(result);
  return parsed.success ? parsed.data.process.processIdentifier : null;
}

export interface CrashFile {
  readonly path: string;
  readonly modifiedAt: number;
}

/**
 * Crash log listing is unsupported on simulators, so its shape is unverified. Accepts any array
 * of objects carrying a path-like string and a date, and keeps `.ips` files only.
 */
export function parseCrashFiles(result: unknown): CrashFile[] {
  const files = findObjectArray(result);
  return files
    .map((file) => ({ path: firstString(file, ["relativePath", "path", "name"]), modifiedAt: firstDate(file) }))
    .filter((file): file is CrashFile => file.path !== null && file.path.endsWith(".ips"))
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
}

function findObjectArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
  }
  if (typeof value !== "object" || value === null) return [];
  for (const nested of Object.values(value)) {
    const found = findObjectArray(nested);
    if (found.length > 0) return found;
  }
  return [];
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

function firstDate(record: Record<string, unknown>): number {
  for (const [key, value] of Object.entries(record)) {
    if (!/date|modified|time/i.test(key)) continue;
    const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(time)) return time;
  }
  return 0;
}

const DESCRIPTION_KEYS = ["NSLocalizedDescription", "NSLocalizedFailureReason", "NSLocalizedRecoverySuggestion"] as const;
const MAX_UNDERLYING_DEPTH = 4;

/**
 * Joins the description, failure reason and recovery suggestion of an NSError's userInfo, and of
 * its underlying errors. The reason ("... is not installed.") is often the useful part.
 */
export function describe(userInfo: unknown, depth = 0): string {
  if (typeof userInfo !== "object" || userInfo === null || depth > MAX_UNDERLYING_DEPTH) return "";
  const record = userInfo as Record<string, unknown>;
  const own = DESCRIPTION_KEYS.map((key) => stringValue(record[key])).filter((text) => text !== "");
  const underlying = record["NSUnderlyingError"];
  const inner = typeof underlying === "object" && underlying !== null && "error" in underlying ? underlying.error : null;
  const innerInfo = typeof inner === "object" && inner !== null && "userInfo" in inner ? inner.userInfo : null;
  return [...own, describe(innerInfo, depth + 1)].filter((text) => text !== "").join(" ");
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "object" && value !== null && "string" in value && typeof value.string === "string") {
    return value.string.trim();
  }
  return "";
}

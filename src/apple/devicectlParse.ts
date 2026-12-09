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

/**
 * Xcode 27's devicectl marks connectionProperties, deviceProperties and hardwareProperties as
 * deprecated in favor of `properties` (connection, hardware, software, state). Both are read;
 * `properties` wins, so the server keeps working once the old fields are removed.
 */
const propertiesSchema = z
  .object({
    connection: z.object({ pairingState: z.string().optional(), transportType: z.string().optional() }).passthrough().default({}),
    hardware: z
      .object({
        deviceType: z.string().optional(),
        platform: z.string().optional(),
        reality: z.string().optional(),
        udid: z.string().optional(),
      })
      .passthrough()
      .default({}),
    software: z
      .object({ osVersionNumber: z.object({ stringValue: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .default({}),
    state: z.object({ name: z.string().optional() }).passthrough().default({}),
  })
  .passthrough();

const deviceSchema = z.object({
  identifier: z.string().optional(),
  properties: propertiesSchema.optional(),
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

/** The fields the server uses, from whichever shape devicectl returned. */
interface DeviceFields {
  readonly name: string | undefined;
  readonly udid: string | undefined;
  readonly osVersion: string | undefined;
  readonly deviceType: string | undefined;
  readonly platform: string | undefined;
  readonly reality: string | undefined;
  readonly pairingState: string | undefined;
  readonly transportType: string | undefined;
}

function fieldsOf(device: RawDevice): DeviceFields {
  const next = device.properties;
  return {
    name: next?.state.name ?? device.deviceProperties.name,
    udid: next?.hardware.udid ?? device.hardwareProperties.udid,
    osVersion: next?.software.osVersionNumber?.stringValue ?? device.deviceProperties.osVersionNumber,
    deviceType: next?.hardware.deviceType ?? device.hardwareProperties.deviceType,
    platform: next?.hardware.platform ?? device.hardwareProperties.platform,
    reality: next?.hardware.reality ?? device.hardwareProperties.reality,
    pairingState: next?.connection.pairingState ?? device.connectionProperties.pairingState,
    transportType: next?.connection.transportType ?? device.connectionProperties.transportType,
  };
}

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
    .map((parsed) => fieldsOf(parsed.data))
    .filter((device) => isUsableDevice(device, options.includeSimulators === true))
    .map(toSummary);
}

function isUsableDevice(device: DeviceFields, includeSimulators: boolean): boolean {
  return (
    device.platform === "iOS" &&
    (device.reality === "physical" || (includeSimulators && device.reality === "simulated")) &&
    device.pairingState === "paired" &&
    typeof device.udid === "string"
  );
}

function toSummary(device: DeviceFields): DeviceSummary {
  return {
    name: device.name ?? "Unnamed device",
    udid: device.udid ?? "",
    iosVersion: device.osVersion ?? "unknown",
    deviceType: device.deviceType ?? "unknown",
    connectionType: connectionTypeOf(device.transportType),
    isLocked: null,
  };
}

/** `wired` (USB) and `localNetwork` (Wi-Fi) are both verified on a real iPhone. */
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

/** Reads `devicectl device info processes`: true when the list holds a process with this pid. */
export function parseProcessRunning(result: unknown, pid: number): boolean {
  const parsed = z
    .object({ runningProcesses: z.array(z.object({ processIdentifier: z.number() }).passthrough()) })
    .safeParse(result);
  return parsed.success && parsed.data.runningProcesses.some((process) => process.processIdentifier === pid);
}

export interface CrashFile {
  readonly path: string;
  readonly modifiedAt: number;
}

/**
 * Reads `devicectl device info files --domain-type systemCrashLogs`. On a real iPhone (iOS 27)
 * each file is `{ name, relativePath, metadata: { lastModDate } }`; other path and date keys are
 * accepted too. Keeps `.ips` files, newest first. Dates have one-second resolution, so ties are
 * broken by the file name, which ends in the crash time.
 */
export function parseCrashFiles(result: unknown): CrashFile[] {
  const files = findObjectArray(result);
  return files
    .map((file) => ({ path: firstString(file, ["relativePath", "path", "name"]), modifiedAt: fileDate(file) }))
    .filter((file): file is CrashFile => file.path !== null && file.path.endsWith(".ips"))
    .sort((a, b) => b.modifiedAt - a.modifiedAt || b.path.localeCompare(a.path));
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

function fileDate(file: Record<string, unknown>): number {
  const metadata = file["metadata"];
  const nested = typeof metadata === "object" && metadata !== null ? firstDate(metadata as Record<string, unknown>) : 0;
  return nested || firstDate(file);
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

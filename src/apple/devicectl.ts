import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { cancellationError, errorCode, RelayError } from "../errors.ts";
import { run, type ExecResult } from "../utils/exec.ts";
import { appearanceArgs, parseAppearance, type AppearanceSettings } from "./appearance.ts";
import {
  mapDeviceError,
  parseCrashFiles,
  parseLaunchedPid,
  parseLockState,
  parseProcessRunning,
  parsePhysicalDevices,
  unwrapResult,
  type DeviceSummary,
  type CrashFile,
} from "./devicectlParse.ts";
import { filterConsoleLines } from "./deviceLogs.ts";
import { launchArgs, LOGGER_ENVIRONMENT, type LaunchOptions } from "./launchOptions.ts";

export type { DeviceSummary } from "./devicectlParse.ts";
export type Runner = typeof run;

const QUERY_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const LAUNCH_TIMEOUT_MS = 60_000;
const CONSOLE_GRACE_MS = 30_000;
const MAX_CONSOLE_BUFFER_LINES = 5_000;
const MAX_CONSOLE_SECONDS = 300;
const MAX_CRASH_REPORT_BYTES = 4 * 1024 * 1024;
const CRASH_DOMAIN = ["--domain-type", "systemCrashLogs"] as const;
const UDID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*)+$/;
const PROCESS_NAME_PATTERN = /^[^-/\0][^/\0]{0,254}$/;
const LAUNCHED_LINE = /^Launched application with .+ bundle identifier\.$/;

export interface CallOptions {
  readonly signal?: AbortSignal;
}

export interface CrashReportOptions extends CallOptions {
  /** Report paths to skip, for example the ones that existed before a relaunch. */
  readonly excluding?: ReadonlySet<string>;
}

export interface LaunchCallOptions extends CallOptions {
  readonly launch?: LaunchOptions;
}

export interface ConsoleOptions extends LaunchCallOptions {
  readonly seconds: number;
  readonly maxLines: number;
  /** Also capture `os_log` and `Logger` messages. Default true. */
  readonly includeLogger?: boolean;
}

export interface ConsoleCapture {
  readonly lines: readonly string[];
  readonly omitted: number;
  /** True when the app exited on its own (for example it crashed) before the time ran out. */
  readonly appExited: boolean;
}

export interface CrashReport {
  readonly path: string;
  readonly text: string;
}

/**
 * Thin wrapper over `xcrun devicectl`. Every call writes JSON to a private temp file, parses it
 * and maps failures to actionable errors. The runner is injectable for tests.
 */
export class Devicectl {
  readonly #run: Runner;
  readonly #includeSimulators: boolean;

  constructor(options: { readonly run?: Runner; readonly includeSimulators?: boolean } = {}) {
    this.#run = options.run ?? run;
    this.#includeSimulators = options.includeSimulators === true;
  }

  /** Paired physical iPhones and iPads. Simulators only with `includeSimulators` (tests). */
  async listDevices(options: CallOptions = {}): Promise<DeviceSummary[]> {
    const result = await this.#call(["list", "devices"], "Listing devices", QUERY_TIMEOUT_MS, options.signal);
    const devices = parsePhysicalDevices(result, { includeSimulators: this.#includeSimulators });
    // A device that cannot report its lock state is still listed, as "unknown". A cancel is not.
    const lockStateOrNull = (udid: string): Promise<boolean | null> =>
      this.lockState(udid, options).catch((error: unknown) => {
        if (options.signal?.aborted === true) throw error;
        return null;
      });
    return Promise.all(devices.map(async (device) => ({ ...device, isLocked: await lockStateOrNull(device.udid) })));
  }

  /** The device with this UDID or name, or the first connected iPhone when no id is given. */
  async resolveDevice(deviceId?: string, options: CallOptions = {}): Promise<DeviceSummary> {
    const devices = await this.listDevices(options);
    if (deviceId !== undefined && deviceId !== "") {
      const match = devices.find((device) => device.udid === deviceId || device.name === deviceId);
      if (match !== undefined) return match;
      const known = devices.map((device) => `"${device.name}" (${device.udid})`).join(", ") || "none";
      throw new RelayError("device_not_found", `No connected device matches "${deviceId}". Connected: ${known}.`);
    }
    const device = devices.find((candidate) => candidate.deviceType === "iPhone") ?? devices[0];
    if (device === undefined) {
      throw new RelayError(
        "no_device",
        "No iPhone connected. Connect it by USB (and tap Trust) or pair it over Wi-Fi in Xcode, then retry.",
      );
    }
    return device;
  }

  /** null when the device cannot report it. */
  async lockState(udid: string, options: CallOptions = {}): Promise<boolean | null> {
    assertUdid(udid);
    const result = await this.#call(["device", "info", "lockState", "--device", udid], "Reading the lock state", QUERY_TIMEOUT_MS, options.signal);
    return parseLockState(result);
  }

  async installApp(udid: string, appPath: string, options: CallOptions = {}): Promise<void> {
    assertUdid(udid);
    if (!isAbsolute(appPath) || !appPath.endsWith(".app")) {
      throw new RelayError("invalid_input", `App bundle path must be absolute and end in .app: ${appPath}`);
    }
    await this.#call(["device", "install", "app", "--device", udid, appPath], "Installing the app", INSTALL_TIMEOUT_MS, options.signal);
  }

  /** Relaunches the app (terminating a running instance) and returns its pid when reported. */
  async launchApp(udid: string, bundleId: string, options: LaunchCallOptions = {}): Promise<number | null> {
    assertUdid(udid);
    assertBundleId(bundleId);
    const args = ["device", "process", "launch", "--device", udid, "--terminate-existing", ...launchArgs(bundleId, options.launch)];
    return parseLaunchedPid(await this.#call(args, "Launching the app", LAUNCH_TIMEOUT_MS, options.signal));
  }

  /** Whether the process is still alive. The filter runs on the device, so the reply stays small. */
  async isProcessRunning(udid: string, pid: number, options: CallOptions = {}): Promise<boolean> {
    assertUdid(udid);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new RelayError("invalid_input", `Not a valid process id: ${String(pid)}`);
    const args = ["device", "info", "processes", "--device", udid, "--filter", `processIdentifier == ${String(pid)}`];
    return parseProcessRunning(await this.#call(args, "Listing processes", QUERY_TIMEOUT_MS, options.signal), pid);
  }

  /** The phone's current light/dark mode and text size, or null when they cannot be read in full. */
  async appearance(udid: string, options: CallOptions = {}): Promise<Required<AppearanceSettings> | null> {
    assertUdid(udid);
    const args = ["device", "info", "appearance", "--device", udid];
    return parseAppearance(await this.#call(args, "Reading the appearance", QUERY_TIMEOUT_MS, options.signal));
  }

  /** Changes the setting for the whole phone; the caller restores it. */
  async setAppearance(udid: string, settings: AppearanceSettings, options: CallOptions = {}): Promise<void> {
    assertUdid(udid);
    const args = ["device", "settings", "appearance", "--device", udid, ...appearanceArgs(settings)];
    await this.#call(args, "Changing the appearance", QUERY_TIMEOUT_MS, options.signal);
  }

  /** Writes a PNG screenshot of the primary display to `destination`. */
  async screenshot(udid: string, destination: string, options: CallOptions = {}): Promise<{ width: number; height: number }> {
    assertUdid(udid);
    if (!isAbsolute(destination) || !destination.endsWith(".png")) {
      throw new RelayError("invalid_input", "Screenshot destination must be an absolute .png path.");
    }
    const args = ["device", "capture", "screenshot", "--device", udid, "--destination", destination];
    const result = await this.#call(args, "Capturing a screenshot", QUERY_TIMEOUT_MS, options.signal);
    const size = result as { width?: unknown; height?: unknown } | null;
    return { width: Number(size?.width ?? 0), height: Number(size?.height ?? 0) };
  }

  /**
   * Relaunches the app with its stdout and stderr attached for `seconds`, then stops devicectl
   * (the app may be terminated with it). Captures `print` and fatal error output, plus `os_log` /
   * `Logger` messages, which iOS mirrors to stderr when the app is launched the way Xcode does.
   */
  async captureConsole(udid: string, bundleId: string, options: ConsoleOptions): Promise<ConsoleCapture> {
    assertUdid(udid);
    assertBundleId(bundleId);
    assertSeconds(options.seconds);
    const environment = { ...(options.includeLogger === false ? {} : LOGGER_ENVIRONMENT), ...options.launch?.environment };
    const launch = launchArgs(bundleId, { ...options.launch, environment });
    const lines: string[] = [];
    let launched = false;
    const collect = (line: string): void => {
      if (LAUNCHED_LINE.test(line.replace(/\r$/, ""))) launched = true;
      lines.push(line);
      if (lines.length > MAX_CONSOLE_BUFFER_LINES) lines.shift();
    };
    // AbortSignal.any needs Node 20.3; forwarding by hand keeps Node 20.0 working.
    const stop = new AbortController();
    const forward = (): void => stop.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", forward, { once: true });
    if (options.signal?.aborted === true) forward();
    const timer = setTimeout(() => stop.abort(), options.seconds * 1000);
    try {
      const args = ["devicectl", "device", "process", "launch", "--device", udid, "--terminate-existing", "--console", ...launch];
      const result = await this.#run("xcrun", args, {
        timeoutMs: options.seconds * 1000 + CONSOLE_GRACE_MS,
        signal: stop.signal,
        onStdoutLine: collect,
        onStderrLine: collect,
      });
      if (options.signal?.aborted === true) {
        throw cancellationError(options.signal, new RelayError("device_command_failed", "Capturing console output was cancelled."));
      }
      if (result.timedOut) throw timeoutError("Capturing console output", result);
      if (!launched && !result.aborted && result.exitCode !== 0) {
        throw mapDeviceError(undefined, consoleFailure(lines, result.stderr), "Launching the app with its console");
      }
      const trimmed = filterConsoleLines(lines, options.maxLines);
      return { lines: trimmed.lines, omitted: trimmed.omitted, appExited: !result.aborted };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", forward);
    }
  }

  /** Paths of the app's crash reports on the device now. Taken before a relaunch to spot a new one. */
  async crashReportPaths(udid: string, processName: string, options: CallOptions = {}): Promise<ReadonlySet<string>> {
    const files = await this.#crashFiles(udid, processName, options.signal);
    return new Set(files.map((file) => file.path));
  }

  /** Newest `.ips` crash report whose file name starts with the app's process name, or null. */
  async latestCrashReport(udid: string, processName: string, options: CrashReportOptions = {}): Promise<CrashReport | null> {
    const files = await this.#crashFiles(udid, processName, options.signal);
    const file = files.find((candidate) => options.excluding?.has(candidate.path) !== true);
    if (file === undefined) return null;

    const dir = await mkdtemp(join(tmpdir(), "iphone-relay-"));
    try {
      const destination = join(dir, "crash.ips");
      const args = ["device", "copy", "from", "--device", udid, ...CRASH_DOMAIN, "--source", file.path, "--destination", destination];
      await this.#call(args, "Copying the crash report", QUERY_TIMEOUT_MS, options.signal);
      return { path: file.path, text: await readCopiedReport(destination) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** The app's crash reports, newest first. */
  async #crashFiles(udid: string, processName: string, signal: AbortSignal | undefined): Promise<CrashFile[]> {
    assertUdid(udid);
    if (!PROCESS_NAME_PATTERN.test(processName)) {
      throw new RelayError("invalid_input", `Not a valid process name: "${processName}"`);
    }
    const listing = await this.#call(["device", "info", "files", "--device", udid, ...CRASH_DOMAIN], "Listing crash reports", QUERY_TIMEOUT_MS, signal);
    return parseCrashFiles(listing).filter((candidate) => {
      const name = basename(candidate.path);
      return !candidate.path.startsWith("-") && (name.startsWith(`${processName}-`) || name.startsWith(`${processName}.`));
    });
  }

  async #call(args: readonly string[], step: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<unknown> {
    const dir = await mkdtemp(join(tmpdir(), "iphone-relay-"));
    try {
      const jsonPath = join(dir, "result.json");
      // Everything after "--" is for the launched app, so devicectl's own flags go before it.
      const separator = args.indexOf("--");
      const end = separator === -1 ? args.length : separator;
      const command = ["devicectl", ...args.slice(0, end), "--quiet", "--json-output", jsonPath, ...args.slice(end)];
      const result = await this.#run("xcrun", command, {
        timeoutMs,
        ...(signal === undefined ? {} : { signal }),
      });
      if (result.timedOut) throw timeoutError(step, result);
      if (result.aborted) throw cancellationError(signal, new RelayError("device_command_failed", `${step} was cancelled.`));
      const document = await readJson(jsonPath);
      if (document === null) throw mapDeviceError(undefined, lastLine(result.stderr || result.stdout), step);
      return unwrapResult(document, step);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export function assertUdid(udid: string): void {
  if (!UDID_PATTERN.test(udid)) throw new RelayError("invalid_input", `Not a valid device id: ${udid}`);
}

export function assertBundleId(bundleId: string): void {
  if (!BUNDLE_ID_PATTERN.test(bundleId)) {
    throw new RelayError("invalid_input", `Not a valid bundle identifier: ${bundleId} (expected e.g. com.example.app).`);
  }
}

function assertSeconds(seconds: number): void {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_CONSOLE_SECONDS) {
    throw new RelayError("invalid_input", `seconds must be between 0 and ${String(MAX_CONSOLE_SECONDS)}.`);
  }
}

/** devicectl prints `ERROR: <title>` and then indented `Key = value` lines with the reason. */
function consoleFailure(lines: readonly string[], stderr: string): string {
  const all = lines.length > 0 ? lines.map((line) => line.replace(/\r$/, "")) : stderr.split("\n");
  const start = all.findIndex((line) => line.startsWith("ERROR:"));
  if (start === -1) return lastLine(all.join("\n"));
  const title = (all[start] ?? "").replace(/^ERROR:\s*/, "").replace(/\s*\(com\.apple\.[^)]*\)+\s*$/, "");
  const details = all
    .slice(start + 1, start + 8)
    .map((line) => /^\s+NSLocalized(?:FailureReason|RecoverySuggestion) = (.+)$/.exec(line)?.[1] ?? "")
    .filter((text) => text !== "");
  return [title, ...details].join(" ");
}

/** `copy from` may treat the destination as a folder; accept either, and cap the size. */
async function readCopiedReport(destination: string): Promise<string> {
  const info = await stat(destination);
  const file = info.isDirectory() ? await singleReportIn(destination) : destination;
  const size = info.isDirectory() ? (await stat(file)).size : info.size;
  if (size > MAX_CRASH_REPORT_BYTES) {
    throw new RelayError("device_command_failed", `The crash report is too large to read (${String(size)} bytes).`);
  }
  return readFile(file, "utf8");
}

async function singleReportIn(dir: string): Promise<string> {
  const reports = (await readdir(dir)).filter((name) => name.endsWith(".ips"));
  const only = reports.length === 1 ? reports[0] : undefined;
  if (only === undefined) throw new RelayError("device_command_failed", "Copying the crash report produced no single .ips file.");
  return join(dir, only);
}

function timeoutError(step: string, result: ExecResult): RelayError {
  return new RelayError(
    "device_command_failed",
    `${step} timed out after ${String(Math.round(result.durationMs / 1000))}s. Check the cable or Wi-Fi connection, unlock the iPhone and retry.`,
  );
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

function lastLine(text: string): string {
  return text.trim().split("\n").pop()?.replace(/^ERROR:\s*/, "").trim() ?? "";
}

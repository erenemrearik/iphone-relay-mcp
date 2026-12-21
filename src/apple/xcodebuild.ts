import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { cancellationError, RelayError } from "../errors.ts";
import { defaultRelayHome } from "../queue/lockManager.ts";
import { run } from "../utils/exec.ts";
import { resolveInside } from "../utils/pathSafety.ts";
import { assertUdid, type Runner } from "./devicectl.ts";
import { BuildLogTrimmer, type TrimmedLog } from "./logTrimmer.ts";

const BUILD_TIMEOUT_MS = 30 * 60_000;
const SETTINGS_TIMEOUT_MS = 2 * 60_000;
/** Build output is consumed line by line; only a small tail is kept in memory. */
export const BUILD_OUTPUT_CHARS = 64 * 1024;
/** `-showBuildSettings -json` for a large workspace can run to several megabytes. */
const SETTINGS_OUTPUT_CHARS = 64 * 1024 * 1024;
const NAME_PATTERN = /^[^-\0][^\0]{0,199}$/;

export interface ProjectRef {
  readonly path: string;
  readonly kind: "project" | "workspace";
}

export interface ResolvedProject extends ProjectRef {
  readonly dir: string;
  readonly name: string;
}

export interface BuildRequest {
  readonly projectPath: string;
  readonly scheme: string;
  readonly udid: string;
  readonly configuration?: string;
  /** Parent folder for per-project derived data. Default `~/.iphone-relay/DerivedData`. */
  readonly derivedDataRoot?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface BuiltApp {
  readonly appPath: string;
  readonly bundleId: string | null;
  readonly executableName: string | null;
}

export type BuildOutcome =
  | { readonly ok: true; readonly app: BuiltApp; readonly durationMs: number }
  | { readonly ok: false; readonly log: TrimmedLog; readonly timedOut: boolean; readonly durationMs: number };

/** Validates a `.xcodeproj` / `.xcworkspace` path from tool input. */
export async function resolveProject(projectPath: string): Promise<ResolvedProject> {
  const path = projectPath.replace(/\/+$/, "");
  const extension = extname(path);
  if (!isAbsolute(path)) {
    throw new RelayError("invalid_input", `projectPath must be absolute: ${projectPath}`);
  }
  if (extension !== ".xcodeproj" && extension !== ".xcworkspace") {
    throw new RelayError("invalid_input", `projectPath must end in .xcodeproj or .xcworkspace: ${projectPath}`);
  }
  const isDirectory = await stat(path).then((info) => info.isDirectory(), () => false);
  if (!isDirectory) throw new RelayError("invalid_input", `Project not found: ${projectPath}`);
  return {
    path,
    kind: extension === ".xcworkspace" ? "workspace" : "project",
    dir: dirname(path),
    name: basename(path, extension),
  };
}

/** One derived data folder per absolute project path: fast incremental builds, no sharing. */
export function derivedDataPath(projectPath: string, root: string = join(defaultRelayHome(), "DerivedData")): string {
  const hash = createHash("sha256").update(projectPath).digest("hex").slice(0, 8);
  const name = basename(projectPath, extname(projectPath)).replace(/[^A-Za-z0-9_-]/g, "_");
  return resolveInside(root, `${name}-${hash}`);
}

export function buildArgs(project: ProjectRef, scheme: string, udid: string, configuration: string, derivedData: string): string[] {
  return [
    project.kind === "workspace" ? "-workspace" : "-project",
    project.path,
    "-scheme", scheme,
    "-configuration", configuration,
    "-destination", `id=${udid}`,
    "-derivedDataPath", derivedData,
    "-allowProvisioningUpdates",
  ];
}

const settingsSchema = z.array(
  z.object({
    target: z.string().optional(),
    buildSettings: z.record(z.string(), z.unknown()),
  }),
);

const APPLICATION = "com.apple.product-type.application";
/** iOS app products; the simulator platform only appears in the opt-in integration test. */
const IOS_PLATFORMS: ReadonlySet<unknown> = new Set(["iphoneos", "iphonesimulator", undefined]);

/**
 * Picks the iOS app product from `xcodebuild -showBuildSettings -json`: the scheme's target if it
 * is one, else a plain application before App Clips or other app-like products. Watch and other
 * non-iOS apps built by the same scheme are skipped.
 */
export function parseBuiltApp(settings: unknown, scheme: string): BuiltApp | null {
  const parsed = settingsSchema.safeParse(settings);
  if (!parsed.success) return null;
  const apps = parsed.data.filter((entry) => {
    const platform = entry.buildSettings["PLATFORM_NAME"];
    return entry.buildSettings["WRAPPER_EXTENSION"] === "app" && IOS_PLATFORMS.has(platform);
  });
  const entry =
    apps.find((candidate) => candidate.target === scheme) ??
    apps.find((candidate) => candidate.buildSettings["PRODUCT_TYPE"] === APPLICATION) ??
    apps[0];
  if (entry === undefined) return null;
  const setting = (key: string): string | null => {
    const value = entry.buildSettings[key];
    return typeof value === "string" && value !== "" ? value : null;
  };
  const dir = setting("TARGET_BUILD_DIR");
  const wrapper = setting("WRAPPER_NAME");
  if (dir === null || wrapper === null) return null;
  return { appPath: join(dir, wrapper), bundleId: setting("PRODUCT_BUNDLE_IDENTIFIER"), executableName: setting("EXECUTABLE_NAME") };
}

export class XcodeBuild {
  readonly #run: Runner;

  constructor(options: { readonly run?: Runner } = {}) {
    this.#run = options.run ?? run;
  }

  /** Builds for one device. Failures come back as a trimmed log, not as an exception. */
  async build(request: BuildRequest): Promise<BuildOutcome> {
    const configuration = request.configuration ?? "Debug";
    assertName("scheme", request.scheme);
    assertName("configuration", configuration);
    assertUdid(request.udid);
    const project = await resolveProject(request.projectPath);
    const derivedData = derivedDataPath(project.path, request.derivedDataRoot);
    const args = buildArgs(project, request.scheme, request.udid, configuration, derivedData);

    const trimmer = new BuildLogTrimmer({ projectDir: project.dir });
    const result = await this.#run("xcodebuild", [...args, "build"], {
      timeoutMs: request.timeoutMs ?? BUILD_TIMEOUT_MS,
      cwd: project.dir,
      maxOutputChars: BUILD_OUTPUT_CHARS,
      onStdoutLine: (line) => trimmer.push(line),
      onStderrLine: (line) => trimmer.push(line),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (result.aborted) throw cancelled(request.signal);
    if (result.exitCode !== 0 || result.timedOut) {
      return { ok: false, log: trimmer.finish(), timedOut: result.timedOut, durationMs: result.durationMs };
    }
    const app = await this.#findApp(args, request.scheme, derivedData, configuration, request.signal);
    return { ok: true, app, durationMs: result.durationMs };
  }

  async #findApp(args: readonly string[], scheme: string, derivedData: string, configuration: string, signal?: AbortSignal): Promise<BuiltApp> {
    const result = await this.#run("xcodebuild", [...args, "-showBuildSettings", "-json"], {
      timeoutMs: SETTINGS_TIMEOUT_MS,
      maxOutputChars: SETTINGS_OUTPUT_CHARS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (result.aborted) throw cancelled(signal);
    const fromSettings = result.exitCode === 0 ? parseBuiltApp(parseSettingsOutput(result.stdout), scheme) : null;
    if (fromSettings !== null && (await exists(fromSettings.appPath))) return fromSettings;

    const productsDir = resolveInside(derivedData, "Build", "Products", `${configuration}-iphoneos`);
    const apps = (await readdir(productsDir).catch(() => [])).filter((name) => name.endsWith(".app"));
    const only = apps.length === 1 ? apps[0] : undefined;
    if (only !== undefined) return { appPath: join(productsDir, only), bundleId: null, executableName: basename(only, ".app") };
    throw new RelayError(
      "app_not_found",
      `Build succeeded but the iOS app could not be located (looked in build settings and ${productsDir}). Check the scheme builds an iOS app.`,
    );
  }
}

export function assertName(field: string, value: string): void {
  if (!NAME_PATTERN.test(value)) {
    throw new RelayError("invalid_input", `${field} must be 1 to 200 characters and must not start with "-".`);
  }
}

export function cancelled(signal: AbortSignal | undefined): RelayError {
  return cancellationError(signal, new RelayError("build_failed", "The build was cancelled."));
}

/** Package resolution can print lines before the JSON array, so parse from the first `[` line. */
export function parseSettingsOutput(stdout: string): unknown {
  const start = stdout.search(/^\[/m);
  if (start === -1) return null;
  try {
    return JSON.parse(stdout.slice(start)) as unknown;
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

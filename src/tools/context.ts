import { Devicectl } from "../apple/devicectl.ts";
import { XcodeBuild } from "../apple/xcodebuild.ts";
import { XcodeTest } from "../apple/xcodeTest.ts";
import type { LockManager } from "../queue/lockManager.ts";
import type { ImagePayload } from "../types.ts";
import { shrinkToJpeg } from "../utils/imageShrink.ts";
import { sleep } from "../utils/signals.ts";

export type DeviceApi = Pick<
  Devicectl,
  "listDevices" | "resolveDevice" | "installApp" | "launchApp" | "isProcessRunning" | "screenshot" | "captureConsole" | "appearance" | "setAppearance" | "crashReportPaths" | "latestCrashReport"
>;
export type BuildApi = Pick<XcodeBuild, "build">;
export type TestApi = Pick<XcodeTest, "test">;
export type LockApi = Pick<LockManager, "acquire" | "status">;

/** Everything a tool handler needs from the outside world; tests pass fakes. */
export interface ToolContext {
  readonly devices: DeviceApi;
  readonly builder: BuildApi;
  readonly tester: TestApi;
  readonly lock: LockApi;
  readonly shrink: (pngPath: string) => Promise<ImagePayload>;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Diagnostics for humans; goes to stderr, never to the agent. */
  readonly log: (message: string) => void;
}

/** Per call: the client's cancel signal and an optional progress reporter. */
export interface RequestContext {
  readonly signal: AbortSignal;
  readonly progress?: (message: string) => void;
}

export function createContext(lock: LockApi, options: { readonly includeSimulators?: boolean } = {}): ToolContext {
  return {
    devices: new Devicectl(options.includeSimulators === true ? { includeSimulators: true } : {}),
    builder: new XcodeBuild(),
    tester: new XcodeTest(),
    lock,
    shrink: (pngPath) => shrinkToJpeg(pngPath),
    sleep,
    log: (message) => console.error(`[iphone-relay] ${message}`),
  };
}

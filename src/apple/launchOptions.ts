import { RelayError } from "../errors.ts";

/** What the app receives when `devicectl` launches it. */
export interface LaunchOptions {
  readonly arguments?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  /** Opened in the app during launch: a deep link with the app's own scheme, or a universal link. */
  readonly openUrl?: string;
}

export const MAX_LAUNCH_VALUES = 20;
export const MAX_LAUNCH_VALUE_CHARS = 2_000;
export const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const OPEN_URL = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\x00-\x1f\x7f]+$/;
/** An argument vector cannot carry a NUL character. */
export const NO_NUL = /^[^\0]*$/;

/**
 * Set by Xcode for the apps it runs: `os_log` and `Logger` messages are then also written to
 * stderr. Debug-level messages and `privacy: .private` masking follow Xcode's behavior too.
 */
export const LOGGER_ENVIRONMENT: Readonly<Record<string, string>> = { OS_ACTIVITY_DT_MODE: "enable" };

/** The end of a `devicectl device process launch` command: options, bundle id, app arguments. */
export function launchArgs(bundleId: string, launch: LaunchOptions = {}): string[] {
  const values = launch.arguments ?? [];
  const environment = launch.environment ?? {};
  assertLaunchOptions(values, environment, launch.openUrl);
  return [
    ...(Object.keys(environment).length === 0 ? [] : ["--environment-variables", JSON.stringify(environment)]),
    ...(launch.openUrl === undefined ? [] : ["--payload-url", launch.openUrl]),
    bundleId,
    // Without "--", devicectl would read an app argument such as -AppleLanguages as its own option.
    ...(values.length === 0 ? [] : ["--", ...values]),
  ];
}

function assertLaunchOptions(values: readonly string[], environment: Readonly<Record<string, string>>, openUrl?: string): void {
  const names = Object.keys(environment);
  if (![...values, ...Object.values(environment)].every((value) => NO_NUL.test(value))) {
    throw new RelayError("invalid_input", "Launch arguments and environment values must not contain NUL characters.");
  }
  if (!names.every((name) => ENVIRONMENT_NAME.test(name))) {
    throw new RelayError("invalid_input", "Environment variable names may contain only letters, digits and underscores.");
  }
  if (openUrl !== undefined && !OPEN_URL.test(openUrl)) {
    throw new RelayError("invalid_input", "openUrl must be a full URL such as myapp://item/42.");
  }
}

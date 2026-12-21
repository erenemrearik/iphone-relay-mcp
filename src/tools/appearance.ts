import type { AppearanceSettings, InterfaceStyle, TextSize } from "../apple/appearance.ts";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { RelayError } from "../errors.ts";
import type { ToolContext } from "./context.ts";
import type { ToolResult } from "./result.ts";

export interface WantedAppearance {
  readonly appearance?: InterfaceStyle | undefined;
  readonly textSize?: TextSize | undefined;
}

const RESTORE_ATTEMPTS = 2;

/**
 * Runs `task` with the requested look and puts the phone's own settings back afterwards, on
 * success, failure and cancel alike. These settings affect the whole phone, not just the app.
 */
export async function withAppearance(
  context: ToolContext,
  device: DeviceSummary,
  wanted: WantedAppearance,
  signal: AbortSignal,
  task: () => Promise<ToolResult>,
): Promise<ToolResult> {
  if (wanted.appearance === undefined && wanted.textSize === undefined) return task();
  const original = await context.devices.appearance(device.udid, { signal });
  if (original === null) {
    throw new RelayError("device_unsupported", "Could not read the iPhone's current appearance, so it was not changed. Retry without appearance and textSize.");
  }
  const restore: AppearanceSettings = {
    ...(wanted.appearance === undefined ? {} : { mode: original.mode }),
    ...(wanted.textSize === undefined ? {} : { textSize: original.textSize, largerSizes: original.largerSizes }),
  };
  let result: ToolResult;
  try {
    await context.devices.setAppearance(device.udid, settingsFor(wanted), { signal });
    result = await task();
  } catch (error) {
    const problem = await restoreAppearance(context, device, restore);
    if (problem === null || !(error instanceof RelayError)) throw error;
    throw new RelayError(error.kind, `${error.message}\n${problem}`, { cause: error });
  }
  const problem = await restoreAppearance(context, device, restore);
  return problem === null ? result : { ...result, content: [...result.content, { type: "text", text: problem }] };
}

function settingsFor(wanted: WantedAppearance): AppearanceSettings {
  return {
    ...(wanted.appearance === undefined ? {} : { mode: wanted.appearance }),
    ...(wanted.textSize === undefined ? {} : { textSize: wanted.textSize }),
    ...(wanted.textSize?.startsWith("accessibility-") === true ? { largerSizes: true } : {}),
  };
}

/** Never uses the call's signal: a cancelled call must still restore the phone. */
async function restoreAppearance(context: ToolContext, device: DeviceSummary, original: AppearanceSettings): Promise<string | null> {
  for (let attempt = 1; attempt <= RESTORE_ATTEMPTS; attempt += 1) {
    try {
      await context.devices.setAppearance(device.udid, original);
      return null;
    } catch (error) {
      context.log(`Could not restore the appearance (attempt ${String(attempt)}): ${String(error)}`);
    }
  }
  const values = [
    ...(original.mode === undefined ? [] : [`appearance ${original.mode}`]),
    ...(original.textSize === undefined ? [] : [`text size ${original.textSize}`]),
  ];
  return `Warning: the iPhone's own settings could not be restored. Tell the user to set them back in Settings: ${values.join(", ")}.`;
}

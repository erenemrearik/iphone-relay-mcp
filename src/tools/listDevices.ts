import type { DeviceSummary } from "../apple/devicectl.ts";
import type { RequestContext, ToolContext } from "./context.ts";
import { guard, plural, textResult, type ToolResult } from "./result.ts";

export const LIST_DESCRIPTION =
  "List the paired iPhones and iPads this Mac can deploy to, with iOS version, connection and lock state. " +
  "Call it to pick a deviceId or to check why a deploy cannot find the phone. " +
  "Simulators are not listed.";

const NO_DEVICE =
  "No iPhone connected. Connect it by USB (and tap Trust) or pair it over Wi-Fi in Xcode, then retry. " +
  "Developer Mode must be on (Settings > Privacy & Security > Developer Mode).";

export function listDevices(context: ToolContext) {
  return (_input: Record<string, never>, request: RequestContext): Promise<ToolResult> =>
    guard(context.log, async () => {
      const devices = await context.devices.listDevices({ signal: request.signal });
      if (devices.length === 0) return textResult(NO_DEVICE);
      return textResult([`${plural(devices.length, "device")}:`, ...devices.map(describeDevice)].join("\n"));
    });
}

function describeDevice(device: DeviceSummary): string {
  const lock = device.isLocked === null ? "lock state unknown" : device.isLocked ? "locked" : "unlocked";
  const connection = device.connectionType === "unknown" ? "connection unknown" : device.connectionType;
  return `- "${device.name}" · ${device.deviceType} · iOS ${device.iosVersion} · ${connection} · ${lock} · id ${device.udid}`;
}

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AppearanceSettings } from "../apple/appearance.ts";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { isRelayError, RelayError } from "../errors.ts";
import { withAppearance, type WantedAppearance } from "./appearance.ts";
import type { ToolContext } from "./context.ts";
import { textResult, type ToolResult } from "./result.ts";

const PHONE = { udid: "00008110-000A11112222801E" } as DeviceSummary;
const OWN = { mode: "dark", textSize: "extra-small", largerSizes: false } as const;

function setup(options: { readonly original?: Required<AppearanceSettings> | null; readonly failures?: number } = {}) {
  const calls: { settings: AppearanceSettings; signal: boolean }[] = [];
  let failures = options.failures ?? 0;
  const context = {
    devices: {
      appearance: async () => (options.original === undefined ? OWN : options.original),
      setAppearance: async (_udid: string, settings: AppearanceSettings, call?: { signal?: AbortSignal }) => {
        calls.push({ settings, signal: call?.signal !== undefined });
        if (calls.length > 1 && failures > 0) {
          failures -= 1;
          throw new Error("offline");
        }
      },
    },
    log: () => undefined,
  } as unknown as ToolContext;
  const run = (wanted: WantedAppearance, task: () => Promise<ToolResult> = async () => textResult("done")) =>
    withAppearance(context, PHONE, wanted, new AbortController().signal, task);
  return { calls, run };
}

describe("withAppearance", () => {
  test("touches nothing when no look is requested", async () => {
    const { calls, run } = setup();

    await run({});

    assert.deepEqual(calls, []);
  });

  test("changes only what was asked and restores it without the call's signal", async () => {
    const mode = setup();
    const size = setup();

    await mode.run({ appearance: "light" });
    await size.run({ textSize: "accessibility-large" });

    assert.deepEqual(mode.calls, [
      { settings: { mode: "light" }, signal: true },
      { settings: { mode: "dark" }, signal: false },
    ]);
    assert.deepEqual(size.calls, [
      { settings: { textSize: "accessibility-large", largerSizes: true }, signal: true },
      { settings: { textSize: "extra-small", largerSizes: false }, signal: false },
    ]);
  });

  test("restores after a failure and keeps the original error", async () => {
    const { calls, run } = setup();
    const task = async (): Promise<never> => Promise.reject(new RelayError("device_locked", "Device locked."));

    await assert.rejects(run({ appearance: "light" }, task), (e: unknown) => isRelayError(e, "device_locked"));

    assert.deepEqual(calls.at(-1)?.settings, { mode: "dark" });
  });

  test("retries a failed restore, then tells the user what to set back", async () => {
    const recovered = setup({ failures: 1 });
    const lost = setup({ failures: 2 });

    const ok = await recovered.run({ appearance: "light" });
    const bad = await lost.run({ appearance: "light", textSize: "large" });

    assert.equal(ok.content.length, 1);
    const note = bad.content.at(-1);
    assert.match(note?.type === "text" ? note.text : "", /could not be restored.*appearance dark, text size extra-small/);
  });

  test("changes nothing when the current settings cannot be read", async () => {
    const { calls, run } = setup({ original: null });

    await assert.rejects(run({ appearance: "light" }), (e: unknown) => isRelayError(e, "device_unsupported"));

    assert.deepEqual(calls, []);
  });
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../utils/exec.ts";
import { shrinkToJpeg } from "../utils/imageShrink.ts";
import { Devicectl } from "./devicectl.ts";
import { XcodeBuild } from "./xcodebuild.ts";

/**
 * Real end-to-end run against a booted iOS Simulator: build the fixture app with xcodebuild,
 * then install, launch and screenshot it through devicectl, then shrink the screenshot.
 * Opt in with `npm run test:integration`; it takes about a minute on a cold build.
 */
const ENABLED = process.env["IPHONE_RELAY_INTEGRATION"] === "1";
const SAMPLE_PROJECT = fileURLToPath(new URL("./__fixtures__/SampleApp/SampleApp.xcodeproj", import.meta.url));

async function bootedSimulatorUdid(): Promise<string | null> {
  const result = await run("xcrun", ["simctl", "list", "devices", "booted", "-j"], { timeoutMs: 30_000 });
  const parsed = JSON.parse(result.stdout) as { devices?: Record<string, { udid?: string; isAvailable?: boolean }[]> };
  const booted = Object.values(parsed.devices ?? {}).flat();
  return booted.find((device) => device.isAvailable !== false)?.udid ?? null;
}

describe("simulator pipeline", { skip: !ENABLED && "set IPHONE_RELAY_INTEGRATION=1 to run" }, () => {
  let dir = "";
  let udid: string | null = null;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "iphone-relay-it-"));
    udid = await bootedSimulatorUdid();
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("builds, installs, launches and screenshots the sample app", { timeout: 10 * 60_000 }, async (context) => {
    if (udid === null) {
      context.skip("no booted simulator");
      return;
    }
    const outcome = await new XcodeBuild().build({ projectPath: SAMPLE_PROJECT, scheme: "SampleApp", udid, derivedDataRoot: dir });
    assert.ok(outcome.ok, outcome.ok ? "" : `build failed: ${JSON.stringify(outcome.log.diagnostics)}`);
    assert.equal(outcome.app.bundleId, "dev.iphonerelay.SampleApp");

    const device = new Devicectl();
    await device.installApp(udid, outcome.app.appPath);
    const pid = await device.launchApp(udid, "dev.iphonerelay.SampleApp");
    assert.ok(pid !== null && pid > 0);

    const png = join(dir, "screen.png");
    const size = await device.screenshot(udid, png);
    assert.ok(size.width > 0 && size.height > size.width);
    const image = await shrinkToJpeg(png);
    assert.equal(image.width, 512);
  });
});

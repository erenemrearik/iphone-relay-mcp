import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LockManager } from "../queue/lockManager.ts";
import { createContext } from "../tools/context.ts";
import { deployAndVerify } from "../tools/deployAndVerify.ts";
import { getDeviceLogs } from "../tools/getDeviceLogs.ts";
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

  test("runs deploy_and_verify and get_device_logs end to end", { timeout: 10 * 60_000 }, async (context) => {
    if (udid === null) {
      context.skip("no booted simulator");
      return;
    }
    const tools = createContext(new LockManager({ dir: join(dir, "relay-home") }), { includeSimulators: true });
    const request = { signal: new AbortController().signal };

    const deployed = await deployAndVerify(tools)(
      { projectPath: SAMPLE_PROJECT, scheme: "SampleApp", deviceId: udid, waitSeconds: 1, takeScreenshot: true },
      request,
    );
    const logs = await getDeviceLogs(tools)(
      { bundleId: "dev.iphonerelay.SampleApp", deviceId: udid, source: "console", seconds: 2, includeLogger: true, lines: 20 },
      request,
    );

    const text = deployed.content[0]?.type === "text" ? deployed.content[0].text : "";
    assert.equal(deployed.isError, undefined, text);
    assert.match(text, /^Deployed SampleApp to /);
    const image = deployed.content.find((part) => part.type === "image");
    assert.ok(image !== undefined && image.type === "image" && image.data.length > 1000);
    assert.equal(logs.isError, undefined, JSON.stringify(logs.content));
    assert.equal((await new LockManager({ dir: join(dir, "relay-home") }).status()).state, "idle");
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { isRelayError, RelayError } from "../errors.ts";
import type { ExecOptions, ExecResult } from "../utils/exec.ts";
import { buildArgs, derivedDataPath, parseBuiltApp, parseSettingsOutput, resolveProject, XcodeBuild } from "./xcodebuild.ts";

const FIXTURES = fileURLToPath(new URL("./__fixtures__/", import.meta.url));
const SAMPLE_PROJECT = join(FIXTURES, "SampleApp", "SampleApp.xcodeproj");
const UDID = "00008110-000A11112222801E";
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

function result(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    command: "xcodebuild",
    args: [],
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
    durationMs: 1234,
    ...overrides,
  };
}

describe("project and argument handling", () => {
  test("accepts an existing .xcodeproj and reports its kind and directory", async () => {
    const project = await resolveProject(SAMPLE_PROJECT);

    assert.equal(project.kind, "project");
    assert.equal(project.name, "SampleApp");
    assert.equal(project.dir, join(FIXTURES, "SampleApp"));
  });

  test("rejects relative, missing and non-Xcode paths", async () => {
    const invalid = (e: unknown): boolean => isRelayError(e, "invalid_input");
    await assert.rejects(resolveProject("SampleApp.xcodeproj"), invalid);
    await assert.rejects(resolveProject("/nope/Missing.xcodeproj"), invalid);
    await assert.rejects(resolveProject(join(FIXTURES, "SampleApp", "SampleApp")), invalid);
  });

  test("builds an argument list for a device, never a shell string", () => {
    const args = buildArgs({ path: "/p/App.xcworkspace", kind: "workspace" }, "App", UDID, "Debug", "/dd");

    assert.deepEqual(args, [
      "-workspace", "/p/App.xcworkspace",
      "-scheme", "App",
      "-configuration", "Debug",
      "-destination", `id=${UDID}`,
      "-derivedDataPath", "/dd",
      "-allowProvisioningUpdates",
    ]);
  });

  test("gives each project its own stable derived data folder", () => {
    const first = derivedDataPath("/Users/dev/A/App.xcodeproj", "/root");

    assert.equal(first, derivedDataPath("/Users/dev/A/App.xcodeproj", "/root"));
    assert.notEqual(first, derivedDataPath("/Users/dev/B/App.xcodeproj", "/root"));
    assert.match(first, /^\/root\/App-[0-9a-f]{8}$/);
  });

  test("finds the .app from real -showBuildSettings output", () => {
    const app = parseBuiltApp(JSON.parse(fixture("xcodebuild/show-build-settings.json")), "SampleApp");

    assert.deepEqual(app, {
      appPath: "/Users/dev/.iphone-relay/DerivedData/SampleApp-1a2b3c4d/Build/Products/Debug-iphoneos/SampleApp.app",
      bundleId: "dev.iphonerelay.SampleApp",
      executableName: "SampleApp",
    });
  });

  test("prefers the app target named like the scheme", () => {
    const entry = (target: string) => ({
      target,
      buildSettings: { TARGET_BUILD_DIR: "/b", WRAPPER_NAME: `${target}.app`, WRAPPER_EXTENSION: "app" },
    });

    assert.equal(parseBuiltApp([entry("Widget"), entry("Main")], "Main")?.appPath, "/b/Main.app");
    assert.equal(parseBuiltApp([{ target: "Lib", buildSettings: { WRAPPER_EXTENSION: "framework" } }], "Lib"), null);
  });

  test("picks the iOS application when the scheme also builds a watch app", () => {
    const entry = (target: string, platform: string, type: string) => ({
      target,
      buildSettings: { TARGET_BUILD_DIR: `/b/${platform}`, WRAPPER_NAME: `${target}.app`, WRAPPER_EXTENSION: "app", PLATFORM_NAME: platform, PRODUCT_TYPE: type },
    });
    const settings = [
      entry("Watch", "watchos", "com.apple.product-type.application"),
      entry("Clip", "iphoneos", "com.apple.product-type.application.on-demand-install-capable"),
      entry("Phone", "iphoneos", "com.apple.product-type.application"),
    ];

    assert.equal(parseBuiltApp(settings, "Production")?.appPath, "/b/iphoneos/Phone.app");
    assert.equal(parseBuiltApp([entry("Phone", "iphonesimulator", "com.apple.product-type.application")], "Phone")?.appPath, "/b/iphonesimulator/Phone.app");
  });

  test("reads build settings JSON even after package resolution output", () => {
    const json = fixture("xcodebuild/show-build-settings.json");
    const stdout = `Resolve Package Graph\n\nResolved source packages:\n  Pkg: /Users/dev/Pkg\n\n${json}`;

    assert.deepEqual(parseSettingsOutput(stdout), JSON.parse(json));
    assert.equal(parseSettingsOutput("not json"), null);
  });
});

describe("XcodeBuild", () => {
  let dir = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "iphone-relay-xb-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("streams a failing build through the trimmer", async () => {
    const lines = fixture("xcodebuild/compile-failure.log").split("\n");
    const builder = new XcodeBuild({
      run: async (_command: string, _args: readonly string[], options: ExecOptions) => {
        lines.forEach((line) => options.onStdoutLine?.(line));
        return result({ exitCode: 65 });
      },
    });

    const outcome = await builder.build({ projectPath: SAMPLE_PROJECT, scheme: "SampleApp", udid: UDID, derivedDataRoot: dir });

    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? null : outcome.log.category, "compile");
    assert.equal(outcome.ok ? 0 : outcome.log.diagnostics.length, 3);
  });

  test("returns the built app after a successful build", async () => {
    const appPath = join(dir, "Build", "Products", "Debug-iphoneos", "SampleApp.app");
    await mkdir(appPath, { recursive: true });
    const settings = [
      {
        target: "SampleApp",
        buildSettings: {
          TARGET_BUILD_DIR: join(dir, "Build", "Products", "Debug-iphoneos"),
          WRAPPER_NAME: "SampleApp.app",
          WRAPPER_EXTENSION: "app",
          PRODUCT_BUNDLE_IDENTIFIER: "dev.iphonerelay.SampleApp",
          EXECUTABLE_NAME: "SampleApp",
        },
      },
    ];
    const calls: string[][] = [];
    const builder = new XcodeBuild({
      run: async (_command: string, args: readonly string[]) => {
        calls.push([...args]);
        return args.includes("-showBuildSettings") ? result({ stdout: JSON.stringify(settings) }) : result();
      },
    });

    const outcome = await builder.build({ projectPath: SAMPLE_PROJECT, scheme: "SampleApp", udid: UDID, derivedDataRoot: dir });

    assert.ok(outcome.ok);
    assert.equal(outcome.app.appPath, appPath);
    assert.equal(calls[0]?.at(-1), "build");
    assert.ok(calls[1]?.includes("-json"));
  });

  test("reports a timeout as a failed build", async () => {
    const builder = new XcodeBuild({ run: async () => result({ timedOut: true, exitCode: null }) });

    const outcome = await builder.build({ projectPath: SAMPLE_PROJECT, scheme: "SampleApp", udid: UDID, derivedDataRoot: dir });

    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? false : outcome.timedOut, true);
  });

  test("rethrows the lock-lost reason when the build is cancelled", async () => {
    const controller = new AbortController();
    controller.abort(new RelayError("lock_lost", "Lost the device lock."));
    const builder = new XcodeBuild({ run: async () => result({ aborted: true, exitCode: null }) });

    await assert.rejects(
      builder.build({ projectPath: SAMPLE_PROJECT, scheme: "SampleApp", udid: UDID, derivedDataRoot: dir, signal: controller.signal }),
      (e: unknown) => isRelayError(e, "lock_lost"),
    );
  });

  test("does not look for the app outside the derived data folder", async () => {
    const outside = join(dir, "outside-iphoneos", "Stray.app");
    await mkdir(outside, { recursive: true });
    const builder = new XcodeBuild({ run: async () => result({ stdout: "[]" }) });
    // From <dir>/<project>/Build/Products, three levels up is <dir>.
    const products = join(derivedDataPath(SAMPLE_PROJECT, dir), "Build", "Products");
    await mkdir(products, { recursive: true });

    await assert.rejects(
      builder.build({
        projectPath: SAMPLE_PROJECT,
        scheme: "SampleApp",
        udid: UDID,
        configuration: "../../../outside",
        derivedDataRoot: dir,
      }),
      (e: unknown) => isRelayError(e, "invalid_input"),
    );
  });

  test("rejects a scheme that looks like an option", async () => {
    const builder = new XcodeBuild({ run: async () => assert.fail("must not run") });

    await assert.rejects(
      builder.build({ projectPath: SAMPLE_PROJECT, scheme: "-quiet", udid: UDID, derivedDataRoot: dir }),
      (e: unknown) => isRelayError(e, "invalid_input"),
    );
  });
});

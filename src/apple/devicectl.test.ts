import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { isRelayError, RelayError } from "../errors.ts";
import type { ExecOptions, ExecResult } from "../utils/exec.ts";
import { Devicectl } from "./devicectl.ts";
import { connectionTypeOf, parseCrashFiles, parseLockState, parsePhysicalDevices, unwrapResult } from "./devicectlParse.ts";
import { filterConsoleLines, summarizeCrashReport } from "./deviceLogs.ts";

const fixture = (name: string): string => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");
const json = (name: string): unknown => JSON.parse(fixture(name));

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: ExecOptions;
}

function result(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    command: "xcrun",
    args: [],
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
    durationMs: 1,
    ...overrides,
  };
}

/** A fake runner that answers each devicectl subcommand with a captured JSON fixture. */
function fakeDevicectl(responses: Record<string, unknown>, calls: Call[] = []) {
  return async (command: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> => {
    calls.push({ command, args, options });
    const key = Object.keys(responses).find((prefix) => args.join(" ").includes(prefix));
    const outputIndex = args.indexOf("--json-output");
    if (key !== undefined && outputIndex !== -1) {
      await writeFile(args[outputIndex + 1] ?? "", JSON.stringify(responses[key]));
    }
    const document = key === undefined ? undefined : (responses[key] as { info?: { outcome?: string } });
    return result({ exitCode: document?.info?.outcome === "success" ? 0 : 1 });
  };
}

const OK = (resultValue: unknown) => ({ info: { outcome: "success" }, result: resultValue });

describe("devicectl parsing", () => {
  test("drops every simulator from a real Xcode 27 device list", () => {
    const resultValue = unwrapResult(json("devicectl/list-devices-simulators.json"), "Listing devices");

    assert.deepEqual(parsePhysicalDevices(resultValue), []);
  });

  test("keeps paired physical iOS devices with their connection type", () => {
    const resultValue = unwrapResult(json("devicectl/list-devices-physical.synthetic.json"), "Listing devices");

    const devices = parsePhysicalDevices(resultValue);

    assert.deepEqual(
      devices.map((d) => [d.name, d.connectionType, d.iosVersion, d.deviceType]),
      [
        ["Test iPhone USB", "USB", "26.1", "iPhone"],
        ["Test iPhone WiFi", "Wi-Fi", "26.2", "iPhone"],
        ["Test iPad", "USB", "26.1", "iPad"],
      ],
    );
  });

  test("reads a real iPhone 17 Pro on iOS 27 connected by USB", () => {
    const devices = parsePhysicalDevices(unwrapResult(json("devicectl/list-devices.physical.json"), "Listing devices"));

    assert.deepEqual(devices, [
      { name: "Test iPhone", udid: "00008150-000A11112222801E", iosVersion: "27.2.1", deviceType: "iPhone", connectionType: "USB", isLocked: null },
    ]);
  });

  test("reads devices from the newer properties block once the deprecated fields are gone", () => {
    const devices = parsePhysicalDevices(unwrapResult(json("devicectl/list-devices.properties-only.derived.json"), "Listing devices"));

    assert.deepEqual(devices, [
      { name: "Test iPhone", udid: "00008150-000A11112222801E", iosVersion: "27.2.1", deviceType: "iPhone", connectionType: "USB", isLocked: null },
    ]);
  });

  test("reads the lock state of a real iPhone while locked and unlocked", () => {
    assert.equal(parseLockState(unwrapResult(json("devicectl/lock-state-locked.physical.json"), "Reading the lock state")), true);
    assert.equal(parseLockState(unwrapResult(json("devicectl/lock-state-unlocked.physical.json"), "Reading the lock state")), false);
  });

  test("tells the agent to unlock when a real iPhone refuses a launch while locked", () => {
    assert.throws(
      () => unwrapResult(json("devicectl/error-launch-locked.physical.json"), "Launching the app"),
      (e: unknown) => isRelayError(e, "device_locked") && /Unlock your iPhone and retry/.test((e as Error).message),
    );
  });

  test("maps unknown transports to unknown", () => {
    assert.equal(connectionTypeOf("sameMachine"), "unknown");
    assert.equal(connectionTypeOf(undefined), "unknown");
  });

  test("turns a real device-not-found error into an actionable message", () => {
    assert.throws(
      () => unwrapResult(json("devicectl/error-device-not-found.json"), "Installing the app"),
      (error: unknown) => isRelayError(error, "device_not_found") && /list_devices/.test(error.message),
    );
  });

  test("reports an unsupported capability with the device's own reason", () => {
    assert.throws(
      () => unwrapResult(json("devicectl/error-capability-unsupported.json"), "Reading the lock state"),
      (error: unknown) => isRelayError(error, "device_unsupported") && /Get Lock State/.test(error.message),
    );
  });

  test("maps locked and Developer Mode errors from their descriptions", () => {
    const locked = { info: { outcome: "failed" }, error: { code: 5, userInfo: { NSLocalizedDescription: "The device is locked." } } };
    const devMode = {
      info: { outcome: "failed" },
      error: { code: 6, userInfo: { NSLocalizedDescription: { string: "Developer Mode is disabled." } } },
    };

    assert.throws(() => unwrapResult(locked, "Launching"), (e: unknown) => isRelayError(e, "device_locked"));
    assert.throws(() => unwrapResult(devMode, "Launching"), (e: unknown) => isRelayError(e, "device_unsupported"));
  });

  test("reads only known lock keys, never a key that merely contains \"locked\"", () => {
    assert.equal(parseLockState({ deviceState: { passcodeRequired: true, isLocked: false } }), false);
    assert.equal(parseLockState({ locked: true }), true);
    assert.equal(parseLockState({ passcodeRequired: true, unlockedSinceBoot: true }), true);
    assert.equal(parseLockState({ unlockedSinceBoot: true }), null);
    assert.equal(parseLockState({ something: "else" }), null);
  });

  test("explains a launch failure with its reason, not just its title", () => {
    assert.throws(
      () => unwrapResult(json("devicectl/error-launch-not-installed.json"), "Launching the app"),
      (e: unknown) => isRelayError(e, "device_command_failed") && /is not installed/.test(e.message) && /failed to launch/.test(e.message),
    );
  });

  test("lists .ips crash files newest first", () => {
    const files = parseCrashFiles({
      files: [
        { relativePath: "SampleApp-2026-12-01.ips", lastModifiedDate: "2026-12-01T10:00:00Z" },
        { relativePath: "notes.txt", lastModifiedDate: "2026-12-09T10:00:00Z" },
        { relativePath: "SampleApp-2026-12-09.ips", lastModifiedDate: "2026-12-09T10:00:00Z" },
      ],
    });

    assert.deepEqual(files.map((f) => f.path), ["SampleApp-2026-12-09.ips", "SampleApp-2026-12-01.ips"]);
  });
});

describe("device logs", () => {
  test("keeps app output and drops devicectl and runtime noise from a real console capture", () => {
    const raw = [
      ...fixture("devicectl/console-crash.stdout.txt").split("\n"),
      ...fixture("devicectl/console-crash.stderr.txt").split("\n"),
      "objc[123]: Class RMConnectionEndpoint is implemented in both /a and /b. One of the two will be used.",
    ];

    const trimmed = filterConsoleLines(raw, 50);

    assert.deepEqual(trimmed.lines, [
      "about to crash: fixture crash",
      "App terminated due to signal 5.",
      "Swift/ContiguousArrayBuffer.swift:692: Fatal error: Index out of range",
    ]);
  });

  test("keeps only the last lines and counts the rest", () => {
    const trimmed = filterConsoleLines(["1", "2", "3", "4"], 2);

    assert.deepEqual(trimmed, { lines: ["3", "4"], omitted: 2 });
    assert.deepEqual(filterConsoleLines(["1", "2"], 0), { lines: [], omitted: 2 });
  });

  test("clips very long console lines and keeps the newest lines within a size budget", () => {
    const huge = filterConsoleLines(["y".repeat(100_000)], 50);
    const many = filterConsoleLines(Array.from({ length: 500 }, (_, i) => `${String(i)} ${"z".repeat(1000)}`), 500);

    assert.ok((huge.lines[0] ?? "").length <= 340);
    assert.match(huge.lines[0] ?? "", /clipped/);
    assert.ok(many.lines.join("\n").length <= 8_000);
    assert.equal(many.lines.length + many.omitted, 500);
    assert.match(many.lines.at(-1) ?? "", /^499 /);
  });

  test("keeps an unreadable crash report summary small", () => {
    const summary = summarizeCrashReport("q".repeat(1_000_000));

    assert.ok(summary.length <= 8_000, String(summary.length));
  });

  test("summarizes a crash report from a real iPhone, keeping long image names apart from symbols", () => {
    const summary = summarizeCrashReport(readFileSync(new URL("./__fixtures__/crash/SampleApp-index-out-of-range.physical.ips", import.meta.url), "utf8"));

    assert.match(summary, /^Crash report: SampleApp 1\.0 \(1\)/);
    assert.match(summary, /static CrashTrigger\.fire\(reason:\)/);
    assert.match(summary, /libswift_Concurrency\.dylib completeTaskWithClosure/);
  });

  test("summarizes a real iOS crash report", () => {
    const summary = summarizeCrashReport(fixture("crash/SampleApp-index-out-of-range.ips"));

    assert.match(summary, /^Crash report: SampleApp 1\.0 \(1\)/);
    assert.match(summary, /Exception: EXC_BREAKPOINT \(SIGTRAP\)/);
    assert.match(summary, /Crashed thread 0 \(com\.apple\.main-thread\):/);
    assert.match(summary, /static CrashTrigger\.fire\(reason:\)/);
    assert.ok(summary.split("\n").length < 25, "summary stays short");
  });

  test("falls back to raw lines for an unknown report format", () => {
    assert.match(summarizeCrashReport("plain text crash\nline two"), /unparsed/);
  });
});

describe("Devicectl client", () => {
  const PHYSICAL = json("devicectl/list-devices-physical.synthetic.json");

  test("lists devices through --json-output and adds the lock state", async () => {
    const calls: Call[] = [];
    const client = new Devicectl({ run: fakeDevicectl({ "list devices": PHYSICAL, lockState: OK({ isLocked: true }) }, calls) });

    const devices = await client.listDevices();

    assert.equal(devices.length, 3);
    assert.ok(devices.every((d) => d.isLocked === true));
    assert.equal(calls[0]?.command, "xcrun");
    assert.deepEqual(calls[0]?.args.slice(0, 3), ["devicectl", "list", "devices"]);
  });

  test("keeps listing devices when the lock state is unsupported", async () => {
    const client = new Devicectl({
      run: fakeDevicectl({ "list devices": PHYSICAL, lockState: json("devicectl/error-capability-unsupported.json") }),
    });

    const devices = await client.listDevices();

    assert.ok(devices.every((d) => d.isLocked === null));
  });

  test("auto-selects the first iPhone and matches an explicit id or name", async () => {
    const client = new Devicectl({ run: fakeDevicectl({ "list devices": PHYSICAL, lockState: OK({}) }) });

    assert.equal((await client.resolveDevice()).name, "Test iPhone USB");
    assert.equal((await client.resolveDevice("00008120-000B33334444802E")).name, "Test iPhone WiFi");
    assert.equal((await client.resolveDevice("Test iPad")).deviceType, "iPad");
    await assert.rejects(client.resolveDevice("nope-0000"), (e: unknown) => isRelayError(e, "device_not_found"));
  });

  test("explains that no iPhone is connected when only simulators exist", async () => {
    const client = new Devicectl({ run: fakeDevicectl({ "list devices": json("devicectl/list-devices-simulators.json") }) });

    await assert.rejects(client.resolveDevice(), (e: unknown) => isRelayError(e, "no_device") && /USB/.test(e.message));
  });

  test("launches with --terminate-existing and returns the pid", async () => {
    const calls: Call[] = [];
    const client = new Devicectl({ run: fakeDevicectl({ "process launch": json("devicectl/process-launch.json") }, calls) });

    const pid = await client.launchApp("00008110-000A11112222801E", "dev.iphonerelay.SampleApp");

    assert.equal(pid, 87897);
    assert.ok(calls[0]?.args.includes("--terminate-existing"));
    assert.equal(calls[0]?.args.at(-4), "dev.iphonerelay.SampleApp", "bundle id comes right before the output flags");
  });

  test("passes launch arguments, environment and a deep link to the app", async () => {
    const calls: Call[] = [];
    const client = new Devicectl({ run: fakeDevicectl({ "process launch": json("devicectl/process-launch.json") }, calls) });

    await client.launchApp("00008110-000A11112222801E", "dev.iphonerelay.SampleApp", {
      launch: { arguments: ["-Flag"], environment: { A: "1" }, openUrl: "sample://a" },
    });

    const args = calls[0]?.args.join(" ") ?? "";
    assert.match(args, /--environment-variables \{"A":"1"\} --payload-url sample:\/\/a dev\.iphonerelay\.SampleApp/);
    // Everything after "--" belongs to the app, so devicectl's own output flags must come first.
    assert.match(args, /--quiet .*--json-output \S+ .*-- -Flag$/);
  });

  test("reads a real iPhone's appearance and writes it back in the form devicectl accepts", async () => {
    const calls: Call[] = [];
    const responses = { "info appearance": json("devicectl/appearance.physical.json"), "settings appearance": OK({}) };
    const client = new Devicectl({ run: fakeDevicectl(responses, calls) });

    const own = await client.appearance("00008150-000A11112222801E");
    assert.deepEqual(own, { mode: "dark", textSize: "extra-small", largerSizes: false });
    await client.setAppearance("00008150-000A11112222801E", own ?? {});

    assert.match(calls[1]?.args.join(" ") ?? "", /--mode dark --text-size extra-small --larger-accessibility-sizes off --quiet/);
  });

  test("does not guess an appearance it cannot read", async () => {
    const client = new Devicectl({ run: fakeDevicectl({ "info appearance": OK({ userInterfaceStyle: "dark", textSize: "Gigantic" }) }) });

    assert.equal(await client.appearance("00008150-000A11112222801E"), null);
  });

  test("tells whether a launched app is still running on a real iPhone", async () => {
    const calls: Call[] = [];
    const running = new Devicectl({ run: fakeDevicectl({ "info processes": json("devicectl/processes-running.physical.json") }, calls) });
    const exited = new Devicectl({ run: fakeDevicectl({ "info processes": json("devicectl/processes-exited.physical.json") }) });

    assert.equal(await running.isProcessRunning("00008150-000A11112222801E", 4242), true);
    assert.equal(await exited.isProcessRunning("00008150-000A11112222801E", 4242), false);
    assert.ok(calls[0]?.args.includes("processIdentifier == 4242"), "filters on the device instead of listing every process");
  });

  test("does not count a different process with the same pid filter result", async () => {
    const other = OK({ runningProcesses: [{ executable: "file:///usr/libexec/other", processIdentifier: 7 }] });
    const client = new Devicectl({ run: fakeDevicectl({ "info processes": other }) });

    assert.equal(await client.isProcessRunning("00008150-000A11112222801E", 4242), false);
  });

  test("rejects a pid that is not a positive integer before running anything", async () => {
    const calls: Call[] = [];
    const client = new Devicectl({ run: fakeDevicectl({}, calls) });

    for (const pid of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(client.isProcessRunning("00008150-000A11112222801E", pid), (e: unknown) => isRelayError(e, "invalid_input"));
    }
    assert.equal(calls.length, 0);
  });

  test("captures a screenshot to a .png destination", async () => {
    const calls: Call[] = [];
    const client = new Devicectl({ run: fakeDevicectl({ "capture screenshot": json("devicectl/capture-screenshot.json") }, calls) });

    const size = await client.screenshot("00008110-000A11112222801E", "/tmp/x/screen.png");

    assert.deepEqual(size, { width: 1206, height: 2622 });
    await assert.rejects(client.screenshot("00008110-000A11112222801E", "/tmp/x/screen.jpg"), (e: unknown) =>
      isRelayError(e, "invalid_input"),
    );
  });

  test("rejects hostile identifiers before running anything", async () => {
    const calls: Call[] = [];
    const client = new Devicectl({ run: fakeDevicectl({}, calls) });

    await assert.rejects(client.launchApp("--help", "dev.iphonerelay.SampleApp"), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(client.launchApp("00008110-000A11112222801E", "-x"), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(client.launchApp("00008110-000A11112222801E", "-x.y"), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(client.launchApp("00008110-000A11112222801E", "--help.z"), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(client.latestCrashReport("00008110-000A11112222801E", ""), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(client.latestCrashReport("00008110-000A11112222801E", "-a"), (e: unknown) => isRelayError(e, "invalid_input"));
    const capture = (seconds: number) =>
      client.captureConsole("00008110-000A11112222801E", "dev.iphonerelay.SampleApp", { seconds, maxLines: 50 });
    await assert.rejects(capture(Number.NaN), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(capture(-1), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(client.installApp("00008110-000A11112222801E", "relative/App.app"), (e: unknown) =>
      isRelayError(e, "invalid_input"),
    );
    assert.equal(calls.length, 0);
  });

  test("reports a timeout with the step that hung", async () => {
    const client = new Devicectl({ run: async () => result({ timedOut: true, exitCode: null }) });

    await assert.rejects(client.installApp("00008110-000A11112222801E", "/tmp/App.app"), (e: unknown) => {
      return isRelayError(e, "device_command_failed") && /Installing the app timed out/.test(e.message);
    });
  });

  test("uses stderr when devicectl wrote no JSON document", async () => {
    const client = new Devicectl({ run: async () => result({ exitCode: 1, stderr: "ERROR: Something broke badly\n" }) });

    await assert.rejects(client.launchApp("00008110-000A11112222801E", "dev.iphonerelay.SampleApp"), (e: unknown) => {
      return isRelayError(e, "device_command_failed") && /Something broke badly/.test(e.message);
    });
  });

  test("captures console output for a bounded time and filters noise", async () => {
    const stdout = fixture("devicectl/console-crash.stdout.txt").trim().split("\n");
    const client = new Devicectl({
      run: async (_command, args, options) => {
        assert.ok(args.includes("--console"));
        stdout.forEach((line) => options.onStdoutLine?.(line));
        options.onStderrLine?.("Swift/ContiguousArrayBuffer.swift:692: Fatal error: Index out of range");
        return result({ exitCode: 1 });
      },
    });

    const capture = await client.captureConsole("00008110-000A11112222801E", "dev.iphonerelay.SampleApp", { seconds: 5, maxLines: 50 });

    assert.equal(capture.appExited, true);
    assert.deepEqual(capture.lines, [
      "about to crash: fixture crash",
      "App terminated due to signal 5.",
      "Swift/ContiguousArrayBuffer.swift:692: Fatal error: Index out of range",
    ]);
  });

  test("shortens the prefix of Logger and NSLog lines", () => {
    const { lines } = filterConsoleLines(
      [
        "2026-12-22 00:40:29.037005+0300 SampleApp[34630:10255873] [probe] LOGGER info\r",
        "2026-12-22 00:40:35.048 SampleApp[34631:10255931] NSLOG line\r",
        "2026-12-22 a line the app printed itself",
      ],
      10,
    );

    assert.deepEqual(lines, ["00:40:29.037 [probe] LOGGER info", "00:40:35.048 NSLOG line", "2026-12-22 a line the app printed itself"]);
  });

  test("asks iOS to mirror Logger messages unless told not to", async () => {
    const seen: string[] = [];
    const client = new Devicectl({
      run: async (_command, args) => {
        seen.push(args.join(" "));
        return result();
      },
    });
    const base = { seconds: 1, maxLines: 5, launch: { environment: { A: "1" }, arguments: ["-x"] } };
    const capture = (options: object) => client.captureConsole("00008110-000A11112222801E", "dev.iphonerelay.SampleApp", { ...base, ...options });

    await capture({});
    await capture({ includeLogger: false });

    assert.match(seen[0] ?? "", /--console --environment-variables \{"OS_ACTIVITY_DT_MODE":"enable","A":"1"\} dev\.iphonerelay\.SampleApp -- -x$/);
    assert.match(seen[1] ?? "", /--environment-variables \{"A":"1"\} /);
  });

  test("turns a console launch failure into an actionable error", async () => {
    const stderr = fixture("devicectl/console-launch-failure.stderr.txt").split("\n");
    const client = new Devicectl({
      run: async (_command, _args, options) => {
        stderr.forEach((line) => options.onStderrLine?.(line));
        return result({ exitCode: 1, stderr: stderr.join("\n") });
      },
    });

    await assert.rejects(
      client.captureConsole("00008110-000A11112222801E", "dev.iphonerelay.NotInstalled", { seconds: 5, maxLines: 50 }),
      (e: unknown) => isRelayError(e, "device_command_failed") && /is not installed/.test(e.message),
    );
  });

  test("stops at the time limit and reports the app as still running", async () => {
    const client = new Devicectl({
      run: async (_command, _args, options) => {
        options.onStdoutLine?.("Launched application with dev.iphonerelay.SampleApp bundle identifier.");
        options.onStdoutLine?.("hello from the app");
        await new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return result({ exitCode: null, signal: "SIGTERM", aborted: true });
      },
    });

    const capture = await client.captureConsole("00008110-000A11112222801E", "dev.iphonerelay.SampleApp", { seconds: 0.05, maxLines: 50 });

    assert.equal(capture.appExited, false);
    assert.deepEqual(capture.lines, ["hello from the app"]);
  });

  test("rethrows the caller's cancel reason instead of returning partial output", async () => {
    const controller = new AbortController();
    const client = new Devicectl({
      run: async (_command, _args, options) => {
        controller.abort(new RelayError("lock_lost", "Lost the device lock."));
        return result({ exitCode: null, aborted: options.signal?.aborted === true });
      },
    });

    await assert.rejects(
      client.captureConsole("00008110-000A11112222801E", "dev.iphonerelay.SampleApp", { seconds: 30, maxLines: 50, signal: controller.signal }),
      (e: unknown) => isRelayError(e, "lock_lost"),
    );
    await assert.rejects(
      new Devicectl({ run: async () => result({ aborted: true, exitCode: null }) }).launchApp(
        "00008110-000A11112222801E",
        "dev.iphonerelay.SampleApp",
        { signal: controller.signal },
      ),
      (e: unknown) => isRelayError(e, "lock_lost"),
    );
  });

  test("does not swallow a cancel while reading lock states", async () => {
    const controller = new AbortController();
    const client = new Devicectl({
      run: async (command, args, options) => {
        if (args.includes("lockState")) {
          controller.abort(new RelayError("lock_aborted", "Cancelled."));
          return result({ aborted: true, exitCode: null });
        }
        return fakeDevicectl({ "list devices": PHYSICAL })(command, args, options);
      },
    });

    await assert.rejects(client.listDevices({ signal: controller.signal }), (e: unknown) => isRelayError(e, "lock_aborted"));
  });

  test("returns the newest crash report for the process", async () => {
    const ips = fixture("crash/SampleApp-index-out-of-range.ips");
    const listing = OK({
      files: [
        { relativePath: "Other-2026-12-09.ips", lastModifiedDate: "2026-12-09T12:00:00Z" },
        { relativePath: "SampleApp-2026-12-09-160341.ips", lastModifiedDate: "2026-12-09T13:03:41Z" },
      ],
    });
    const client = new Devicectl({
      run: async (command, args, options) => {
        if (args.includes("copy")) {
          await writeFile(args[args.indexOf("--destination") + 1] ?? "", ips);
          await writeFile(args[args.indexOf("--json-output") + 1] ?? "", JSON.stringify(OK({})));
          return result();
        }
        return fakeDevicectl({ "info files": listing })(command, args, options);
      },
    });

    const report = await client.latestCrashReport("00008110-000A11112222801E", "SampleApp");

    assert.equal(report?.path, "SampleApp-2026-12-09-160341.ips");
    assert.equal(report?.text, ips);
    assert.equal(await client.latestCrashReport("00008110-000A11112222801E", "Missing"), null);
    assert.equal(
      await client.latestCrashReport("00008110-000A11112222801E", "SampleApp", { excluding: new Set(["SampleApp-2026-12-09-160341.ips"]) }),
      null,
    );
    assert.deepEqual(await client.crashReportPaths("00008110-000A11112222801E", "SampleApp"), new Set(["SampleApp-2026-12-09-160341.ips"]));
  });

  test("reads the crash file listing of a real iPhone", () => {
    const files = parseCrashFiles(unwrapResult(json("devicectl/crash-files.physical.json"), "Listing crash reports"));

    assert.deepEqual(
      files.filter((f) => f.path.startsWith("SampleApp-")).map((f) => f.path),
      ["SampleApp-2026-12-09-172408.ips", "SampleApp-2026-12-09-172405.ips"],
    );
  });
});

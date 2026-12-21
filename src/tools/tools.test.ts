import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cancellationError, RelayError } from "../errors.ts";
import type { QueueStatus } from "../types.ts";
import type { DeviceSummary } from "../apple/devicectl.ts";
import { trimBuildLog } from "../apple/logTrimmer.ts";
import type { BuildApi, DeviceApi, LockApi, ToolContext } from "./context.ts";
import { deployAndVerify } from "./deployAndVerify.ts";
import { getDeviceLogs } from "./getDeviceLogs.ts";
import { listDevices } from "./listDevices.ts";
import { queueStatus } from "./queueStatus.ts";
import { textResult, type ToolResult } from "./result.ts";

const fixture = (name: string): string => readFileSync(new URL(`../apple/__fixtures__/${name}`, import.meta.url), "utf8");

const PHONE: DeviceSummary = {
  name: "Test iPhone",
  udid: "00008110-000A11112222801E",
  iosVersion: "26.1",
  deviceType: "iPhone",
  connectionType: "USB",
  isLocked: false,
};
const IDLE: QueueStatus = { state: "idle", holder: null, waiting: [] };
const PROJECT = fileURLToPath(new URL("../apple/__fixtures__/SampleApp/SampleApp.xcodeproj", import.meta.url));

function fakeLock(events: string[], waitedMs = 0): LockApi {
  return {
    async acquire(options) {
      events.push(`acquire ${options.label}`);
      options.onWait?.({ ahead: 2, status: IDLE });
      return {
        id: "job-1",
        label: options.label,
        waitedMs,
        signal: new AbortController().signal,
        release: async () => {
          events.push("release");
        },
      };
    },
    async status() {
      return IDLE;
    },
  };
}

function fakeDevices(events: string[], overrides: Partial<DeviceApi> = {}): DeviceApi {
  return {
    listDevices: async () => [PHONE],
    resolveDevice: async () => PHONE,
    installApp: async (_udid, appPath) => {
      events.push(`install ${appPath}`);
    },
    launchApp: async (_udid, bundleId) => {
      events.push(`launch ${bundleId}`);
      return 4242;
    },
    screenshot: async (_udid, destination) => {
      events.push("screenshot");
      await writeFile(destination, "png");
      return { width: 1206, height: 2622 };
    },
    isProcessRunning: async (_udid, pid) => {
      events.push(`running? ${String(pid)}`);
      return true;
    },
    captureConsole: async () => ({ lines: ["hello"], omitted: 0, appExited: false }),
    appearance: async () => ({ mode: "light", textSize: "large", largerSizes: false }),
    setAppearance: async (_udid, settings) => {
      events.push(`appearance ${JSON.stringify(settings)}`);
    },
    crashReportPaths: async () => new Set<string>(),
    latestCrashReport: async () => null,
    ...overrides,
  };
}

const okBuild: BuildApi = {
  build: async () => ({
    ok: true,
    app: { appPath: "/dd/SampleApp.app", bundleId: "dev.iphonerelay.SampleApp", executableName: "SampleApp" },
    durationMs: 41_200,
  }),
};

function context(events: string[], parts: Partial<ToolContext> = {}): ToolContext {
  return {
    devices: fakeDevices(events),
    builder: okBuild,
    tester: { test: async () => Promise.reject(new Error("not used in these tests")) },
    lock: fakeLock(events),
    shrink: async () => ({ base64: "anBn", mimeType: "image/jpeg", width: 512, height: 1113, bytes: 3 }),
    sleep: async (ms) => {
      events.push(`sleep ${String(ms)}`);
    },
    log: () => undefined,
    ...parts,
  };
}

const request = (progress: string[] = []) => ({ signal: new AbortController().signal, progress: (m: string) => progress.push(m) });
const textOf = (result: ToolResult): string =>
  result.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");

const DEPLOY = {
  projectPath: PROJECT,
  scheme: "SampleApp",
  waitSeconds: 3,
  takeScreenshot: true,
};

describe("deploy_and_verify", () => {
  test("builds, installs, launches, waits and returns one screenshot", async () => {
    const events: string[] = [];
    const progress: string[] = [];

    const result = await deployAndVerify(context(events, { lock: fakeLock(events, 12_000) }))(DEPLOY, request(progress));

    assert.equal(result.isError, undefined);
    assert.deepEqual(events, [
      "acquire SampleApp",
      "install /dd/SampleApp.app",
      "launch dev.iphonerelay.SampleApp",
      "sleep 3000",
      "running? 4242",
      "screenshot",
      "release",
    ]);
    const text = textOf(result);
    assert.match(text, /^Deployed SampleApp to "Test iPhone" \(iOS 26\.1, USB\)\./);
    assert.match(text, /Build 41\.2s/);
    assert.match(text, /Waited 12s in the device queue/);
    assert.doesNotMatch(text, /Note:/);
    assert.equal(result.content.filter((part) => part.type === "image").length, 1);
    assert.ok(progress.some((m) => /2 jobs ahead/.test(m)));
  });

  test("launches with the given arguments, environment and deep link", async () => {
    const launches: unknown[] = [];
    const devices = fakeDevices([], {
      launchApp: async (_udid, _bundleId, options) => {
        launches.push(options?.launch);
        return 4242;
      },
    });

    await deployAndVerify(context([], { devices }))(
      { ...DEPLOY, launchArguments: ["-AppleLanguages", "(tr)"], environment: { API: "staging" }, openUrl: "sample://item/42" },
      request(),
    );

    assert.deepEqual(launches, [{ arguments: ["-AppleLanguages", "(tr)"], environment: { API: "staging" }, openUrl: "sample://item/42" }]);
  });

  test("shows the app in the requested look and restores the phone after the screenshot", async () => {
    const events: string[] = [];

    const result = await deployAndVerify(context(events))({ ...DEPLOY, appearance: "dark", textSize: "accessibility-large" }, request());

    const at = (prefix: string): number => events.findIndex((event) => event.startsWith(prefix));
    assert.ok(at('appearance {"mode":"dark"') < at("launch"));
    assert.ok(at("screenshot") < at('appearance {"mode":"light","textSize":"large","largerSizes":false}'));
    assert.equal(events.at(-1), "release");
    assert.match(textOf(result), /Shown in dark mode, text size accessibility-large, for this run only\./);
  });

  test("reports a crash right after launch with this run's crash report instead of a screenshot", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      crashReportPaths: async (_udid, processName) => {
        events.push(`list before ${processName}`);
        return new Set(["SampleApp-old.ips"]);
      },
      isProcessRunning: async () => false,
      latestCrashReport: async (_udid, _name, options) => {
        events.push(`crash excluding ${[...(options?.excluding ?? [])].join(",")}`);
        return { path: "SampleApp-new.ips", text: fixture("crash/SampleApp-index-out-of-range.ips") };
      },
    });

    const result = await deployAndVerify(context(events, { devices }))(DEPLOY, request());

    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.match(text, /^SampleApp stopped running within 3s of launch on "Test iPhone"/);
    assert.match(text, /Build 41\.2s/);
    assert.match(text, /Crash report: SampleApp/);
    assert.match(text, /\(SampleApp-new\.ips\)/);
    assert.equal(result.content.filter((part) => part.type === "image").length, 0, "no screenshot of the home screen");
    assert.deepEqual(events.slice(0, 3), ["acquire SampleApp", "install /dd/SampleApp.app", "list before SampleApp"]);
    assert.ok(events.includes("crash excluding SampleApp-old.ips"));
    assert.equal(events.at(-1), "release");
  });

  test("still returns the screenshot when the process check itself fails", async () => {
    const events: string[] = [];
    const logged: string[] = [];
    const devices = fakeDevices(events, {
      isProcessRunning: async () => {
        throw new RelayError("device_command_failed", "Listing processes failed.");
      },
    });

    const result = await deployAndVerify(context(events, { devices, log: (m) => logged.push(m) }))(DEPLOY, request());

    assert.equal(result.isError, undefined);
    assert.match(textOf(result), /^Deployed SampleApp/);
    assert.match(textOf(result), /Note: could not confirm that the app is still running\./);
    assert.equal(result.content.filter((part) => part.type === "image").length, 1);
    assert.ok(logged.some((m) => /Listing processes failed/.test(m)));
  });

  test("skips the process check when the launch reports no pid", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      launchApp: async () => null,
      isProcessRunning: async () => {
        throw new Error("must not be called");
      },
    });

    const result = await deployAndVerify(context(events, { devices }))(DEPLOY, request());

    assert.equal(result.isError, undefined);
    assert.match(textOf(result), /^Deployed SampleApp/);
    assert.match(textOf(result), /Note: could not confirm that the app is still running\./);
  });

  test("returns only the trimmed compiler errors when the build fails", async () => {
    const events: string[] = [];
    const log = trimBuildLog(fixture("xcodebuild/compile-failure.log"), { projectDir: "/Users/dev/SampleApp" });
    const builder: BuildApi = { build: async () => ({ ok: false, log, timedOut: false, durationMs: 9_000 }) };

    const result = await deployAndVerify(context(events, { builder }))(DEPLOY, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Build failed \(compile\): 3 errors\./);
    assert.deepEqual(events, ["acquire SampleApp", "release"]);
  });

  test("turns a device error into one actionable sentence and still releases the lock", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      installApp: async () => {
        throw new RelayError("device_locked", "Device locked. Unlock your iPhone and retry.");
      },
    });

    const result = await deployAndVerify(context(events, { devices }))(DEPLOY, request());

    assert.equal(result.isError, true);
    assert.equal(textOf(result), "Device locked. Unlock your iPhone and retry.");
    assert.equal(events.at(-1), "release");
  });

  test("leaves out a connection type the device did not report", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, { resolveDevice: async () => ({ ...PHONE, connectionType: "unknown" }) });

    const result = await deployAndVerify(context(events, { devices }))(DEPLOY, request());

    assert.match(textOf(result), /^Deployed SampleApp to "Test iPhone" \(iOS 26\.1\)\./);
  });

  test("skips the screenshot when asked and never sleeps for zero seconds", async () => {
    const events: string[] = [];

    const result = await deployAndVerify(context(events))({ ...DEPLOY, waitSeconds: 0, takeScreenshot: false }, request());

    assert.ok(!events.includes("screenshot"));
    assert.ok(!events.some((event) => event.startsWith("sleep")));
    assert.equal(result.content.length, 1);
  });

  test("asks for bundleId when the build settings do not name one", async () => {
    const events: string[] = [];
    const builder: BuildApi = {
      build: async () => ({ ok: true, app: { appPath: "/dd/App.app", bundleId: null, executableName: "App" }, durationMs: 1 }),
    };

    const result = await deployAndVerify(context(events, { builder }))(DEPLOY, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /bundleId/);
    assert.equal(events.at(-1), "release");
  });

  test("rejects a missing project before queueing for the device", async () => {
    const events: string[] = [];

    const result = await deployAndVerify(context(events))({ ...DEPLOY, projectPath: "/nope/Missing.xcodeproj" }, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /Project not found/);
    assert.deepEqual(events, []);
  });

  test("stops and reports lock loss when another job takes the device mid-build", async () => {
    const events: string[] = [];
    const lost = new AbortController();
    const lock: LockApi = {
      acquire: async (options) => ({
        id: "1",
        label: options.label,
        waitedMs: 0,
        signal: lost.signal,
        release: async () => {
          events.push("release");
        },
      }),
      status: async () => IDLE,
    };
    const builder: BuildApi = {
      build: async ({ signal }) => {
        lost.abort(new RelayError("lock_lost", "Lost the device lock: another job took it. Retry the request."));
        throw cancellationError(signal, new RelayError("build_failed", "The build was cancelled."));
      },
    };

    const result = await deployAndVerify(context(events, { lock, builder }))(DEPLOY, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Lost the device lock/);
    assert.deepEqual(events, ["release"]);
  });

  test("a failing lock release does not hide a successful deploy", async () => {
    const logged: string[] = [];
    const lock: LockApi = {
      acquire: async (options) => ({
        id: "1",
        label: options.label,
        waitedMs: 0,
        signal: new AbortController().signal,
        release: async () => {
          throw new RelayError("lock_io", "Could not write lock.json.");
        },
      }),
      status: async () => IDLE,
    };

    const result = await deployAndVerify(context([], { lock, log: (m) => logged.push(m) }))(DEPLOY, request());

    assert.equal(result.isError, undefined);
    assert.ok(logged.some((m) => m.includes("Could not write lock.json")));
  });

  test("rejects an unknown device before queueing for it", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      resolveDevice: async () => {
        throw new RelayError("device_not_found", 'No connected device matches "nope".');
      },
    });

    const result = await deployAndVerify(context(events, { devices }))({ ...DEPLOY, deviceId: "nope" }, request());

    assert.match(textOf(result), /No connected device matches/);
    assert.deepEqual(events, []);
  });

  test("reports a timeout in the queue without touching the device", async () => {
    const events: string[] = [];
    const lock: LockApi = {
      acquire: async () => {
        throw new RelayError("lock_timeout", "Device busy: Other (pid 1) has held it for 900s. Retry later or call queue_status.");
      },
      status: async () => IDLE,
    };

    const result = await deployAndVerify(context(events, { lock }))(DEPLOY, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Device busy/);
    assert.deepEqual(events, []);
  });

  test("hides unexpected internal errors behind a short message", async () => {
    const events: string[] = [];
    const logged: string[] = [];
    const devices = fakeDevices(events, {
      resolveDevice: async () => {
        throw new TypeError("boom at line 3");
      },
    });

    const result = await deployAndVerify(context(events, { devices, log: (m) => logged.push(m) }))(DEPLOY, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Unexpected error: boom at line 3/);
    assert.ok(logged.some((m) => m.includes("TypeError")));
  });
});

describe("get_device_logs", () => {
  const LOGS = { bundleId: "dev.iphonerelay.SampleApp", source: "console" as const, seconds: 5, lines: 50, includeLogger: true };

  test("relaunches the app with its console and says so", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      captureConsole: async () => ({ lines: ["ready", "tapped"], omitted: 7, appExited: false }),
    });

    const result = await getDeviceLogs(context(events, { devices }))(LOGS, request());

    const text = textOf(result);
    assert.match(text, /^Console of dev\.iphonerelay\.SampleApp on "Test iPhone" for 5s \(the app was relaunched\):/);
    assert.match(text, /ready\ntapped/);
    assert.match(text, /7 earlier lines omitted/);
    assert.deepEqual(events, ["acquire dev.iphonerelay.SampleApp", "release"]);
  });

  test("passes launch options on and explains an empty console", async () => {
    const seen: object[] = [];
    const devices = fakeDevices([], {
      captureConsole: async (_udid, _bundleId, options) => {
        seen.push({ includeLogger: options.includeLogger, launch: options.launch });
        return { lines: [], omitted: 0, appExited: false };
      },
    });
    const logs = getDeviceLogs(context([], { devices }));

    const withLogger = await logs({ ...LOGS, launchArguments: ["-Flag"], environment: { A: "1" }, openUrl: "sample://a" }, request());
    const without = await logs({ ...LOGS, includeLogger: false }, request());

    assert.deepEqual(seen, [
      { includeLogger: true, launch: { arguments: ["-Flag"], environment: { A: "1" }, openUrl: "sample://a" } },
      { includeLogger: false, launch: {} },
    ]);
    assert.match(textOf(withLogger), /OS_ACTIVITY_MODE=debug/);
    assert.match(textOf(without), /set includeLogger to true/);
  });

  test("adds the crash report summary when the app dies during capture", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      captureConsole: async () => ({ lines: ["Fatal error: Index out of range"], omitted: 0, appExited: true }),
      latestCrashReport: async (_udid, processName) => {
        events.push(`crash ${processName}`);
        return { path: "SampleApp-1.ips", text: fixture("crash/SampleApp-index-out-of-range.ips") };
      },
    });

    const result = await getDeviceLogs(context(events, { devices }))(LOGS, request());

    const text = textOf(result);
    assert.match(text, /The app exited during the capture/);
    assert.match(text, /Exception: EXC_BREAKPOINT/);
    assert.ok(events.includes("crash SampleApp"));
  });

  test("waits for this run's crash report instead of showing an older one", async () => {
    const events: string[] = [];
    let calls = 0;
    const devices = fakeDevices(events, {
      crashReportPaths: async () => {
        events.push("list before");
        return new Set(["SampleApp-old.ips"]);
      },
      captureConsole: async () => {
        events.push("capture");
        return { lines: ["Fatal error: Index out of range"], omitted: 0, appExited: true };
      },
      latestCrashReport: async (_udid, _name, options) => {
        events.push(`crash excluding ${[...(options?.excluding ?? [])].join(",")}`);
        calls += 1;
        // iOS writes the report a moment after the process dies.
        return calls < 3 ? null : { path: "SampleApp-new.ips", text: fixture("crash/SampleApp-index-out-of-range.ips") };
      },
    });

    const result = await getDeviceLogs(context(events, { devices }))(LOGS, request());

    assert.match(textOf(result), /\(SampleApp-new\.ips\)/);
    assert.deepEqual(
      events.filter((e) => !e.startsWith("acquire") && e !== "release"),
      ["list before", "capture", "crash excluding SampleApp-old.ips", "sleep 1000", "crash excluding SampleApp-old.ips", "sleep 1000", "crash excluding SampleApp-old.ips"],
    );
  });

  test("says when iOS has not written a crash report for this run yet", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      captureConsole: async () => ({ lines: ["bye"], omitted: 0, appExited: true }),
    });

    const result = await getDeviceLogs(context(events, { devices }))(LOGS, request());

    assert.equal(result.isError, undefined);
    assert.match(textOf(result), /No new crash report yet/);
    assert.match(textOf(result), /source "crash"/);
    assert.ok(events.filter((e) => e === "sleep 1000").length >= 5);
  });

  test("keeps the console output when the crash report cannot be read", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      captureConsole: async () => ({ lines: ["bye"], omitted: 0, appExited: true }),
      latestCrashReport: async () => {
        throw new RelayError("device_unsupported", "Listing crash reports is not supported by this device.");
      },
    });

    const result = await getDeviceLogs(context(events, { devices }))(LOGS, request());

    assert.equal(result.isError, undefined);
    assert.match(textOf(result), /Crash report unavailable: Listing crash reports is not supported/);
  });

  test("does not report success when the lock is lost while reading the crash report", async () => {
    const events: string[] = [];
    const lost = new AbortController();
    const lock: LockApi = {
      acquire: async (options) => ({ id: "1", label: options.label, waitedMs: 0, signal: lost.signal, release: async () => undefined }),
      status: async () => IDLE,
    };
    const devices = fakeDevices(events, {
      captureConsole: async () => ({ lines: ["bye"], omitted: 0, appExited: true }),
      latestCrashReport: async (_udid, _name, options) => {
        lost.abort(new RelayError("lock_lost", "Lost the device lock: stale. Retry the request."));
        throw cancellationError(options?.signal, new RelayError("device_command_failed", "cancelled"));
      },
    });

    const result = await getDeviceLogs(context(events, { devices, lock }))(LOGS, request());

    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Lost the device lock/);
  });

  test("reads only the crash report when asked, using the process name override", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, {
      latestCrashReport: async (_udid, processName) => {
        events.push(`crash ${processName}`);
        return null;
      },
    });

    const result = await getDeviceLogs(context(events, { devices }))({ ...LOGS, source: "crash", processName: "My App" }, request());

    assert.match(textOf(result), /No crash report for "My App" on "Test iPhone"/);
    assert.ok(events.includes("crash My App"));
  });

  test("explains why the console can be empty", async () => {
    const events: string[] = [];
    const devices = fakeDevices(events, { captureConsole: async () => ({ lines: [], omitted: 0, appExited: false }) });

    const result = await getDeviceLogs(context(events, { devices }))(LOGS, request());

    assert.match(textOf(result), /os_log/);
  });
});

describe("list_devices and queue_status", () => {
  test("lists each device on one line", async () => {
    const devices = fakeDevices([], {
      listDevices: async () => [PHONE, { ...PHONE, name: "Old iPad", deviceType: "iPad", connectionType: "Wi-Fi", isLocked: null }],
    });

    const result = await listDevices(context([], { devices }))({}, request());

    assert.equal(
      textOf(result),
      [
        "2 devices:",
        '- "Test iPhone" · iPhone · iOS 26.1 · USB · unlocked · id 00008110-000A11112222801E',
        '- "Old iPad" · iPad · iOS 26.1 · Wi-Fi · lock state unknown · id 00008110-000A11112222801E',
      ].join("\n"),
    );
  });

  test("says how to connect a phone when none is paired", async () => {
    const devices = fakeDevices([], { listDevices: async () => [] });

    const result = await listDevices(context([], { devices }))({}, request());

    assert.equal(result.isError, undefined);
    assert.match(textOf(result), /^No iPhone connected\./);
  });

  test("shows the holder and the waiting jobs", async () => {
    const busy: QueueStatus = {
      state: "busy",
      holder: { label: "SampleApp", pid: 101, heldForMs: 42_400 },
      waiting: [{ label: "OtherApp", pid: 202, waitingForMs: 5_000 }],
    };
    const lock: LockApi = { acquire: async () => assert.fail("must not lock"), status: async () => busy };

    assert.equal(textOf(await queueStatus(context([], { lock }))({}, request())), [
      "Device busy: SampleApp (pid 101) for 42s.",
      "Waiting (1):",
      "1. OtherApp (pid 202) for 5s",
    ].join("\n"));
    assert.equal(textOf(await queueStatus(context([]))({}, request())), "Device idle. No jobs waiting.");
  });
});

describe("tool results stay small", () => {
  test("clips any text result to a fixed budget and says so", () => {
    const result = textResult("x".repeat(100_000));

    const text = textOf(result);
    assert.ok(text.length <= 16_100, String(text.length));
    assert.match(text, /characters omitted/);
  });
});

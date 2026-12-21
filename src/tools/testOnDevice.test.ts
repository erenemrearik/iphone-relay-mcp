import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DeviceSummary } from "../apple/devicectl.ts";
import type { TestReport } from "../apple/testResults.ts";
import type { TestOutcome, TestRequest } from "../apple/xcodeTest.ts";
import type { ToolContext } from "./context.ts";
import { testOnDevice, type TestInput } from "./testOnDevice.ts";

const PROJECT = fileURLToPath(new URL("../apple/__fixtures__/SampleApp/SampleApp.xcodeproj", import.meta.url));
const INPUT: TestInput = { projectPath: PROJECT, scheme: "SampleApp", timeoutMinutes: 15 };
const PHONE: DeviceSummary = {
  name: "Test iPhone", udid: "00008110-000A11112222801E", iosVersion: "26.1", deviceType: "iPhone", connectionType: "USB", isLocked: false,
};
const EMPTY_LOG = { category: "unknown", diagnostics: [], omitted: 0, tail: [] } as unknown as TestOutcome["log"];
const REPORT: TestReport = { passed: 3, failed: 0, skipped: 1, failures: [] };

interface Setup {
  readonly outcome?: Partial<TestOutcome>;
  readonly locked?: readonly boolean[];
  readonly waitedMs?: number;
}

async function call(setup: Setup, input: Partial<TestInput> = {}) {
  const events: string[] = [];
  const requests: TestRequest[] = [];
  const locked = [...(setup.locked ?? [])];
  const context = {
    devices: { resolveDevice: async () => ({ ...PHONE, isLocked: locked.shift() ?? false }) },
    tester: {
      test: async (request: TestRequest) => {
        requests.push(request);
        return { succeeded: true, timedOut: false, report: REPORT, log: EMPTY_LOG, projectDir: "/p", durationMs: 17_900, ...setup.outcome };
      },
    },
    lock: {
      acquire: async () => {
        events.push("acquire");
        return { id: "1", label: "", waitedMs: setup.waitedMs ?? 0, signal: new AbortController().signal, release: async () => void events.push("release") };
      },
    },
    log: () => undefined,
  } as unknown as ToolContext;
  const result = await testOnDevice(context)({ ...INPUT, ...input }, { signal: new AbortController().signal });
  const part = result.content[0];
  return { text: part?.type === "text" ? part.text : "", isError: result.isError === true, events, requests };
}

const failed = (report: Partial<TestReport>): Setup => ({ outcome: { succeeded: false, report: { ...REPORT, ...report } } });

describe("test_on_device", () => {
  test("answers a passing run with one line", async () => {
    const { text, isError, events, requests } = await call({}, { onlyTesting: ["AppTests"], timeoutMinutes: 2 });

    assert.equal(text, 'Tests passed on "Test iPhone" (iOS 26.1) in 17.9s, build included: 3 passed, 1 skipped.');
    assert.equal(isError, false);
    assert.deepEqual(events, ["acquire", "release"]);
    assert.deepEqual(requests[0]?.onlyTesting, ["AppTests"]);
    assert.equal(requests[0]?.timeoutMs, 120_000);
  });

  test("lists only the failing tests", async () => {
    const failures = [{ tests: ["AppTests/testA"], message: "not equal", location: { file: "/p/AppTests/A.swift", line: 9 } }];

    const { text, isError } = await call(failed({ failed: 1, failures }));

    assert.equal(isError, true);
    assert.match(text, /^Tests failed .*: 1 failed, 3 passed, 1 skipped\.\n\nAppTests\/testA\n {2}AppTests\/A\.swift:9: not equal$/);
  });

  test("points to the crash report when the tests crashed", async () => {
    const failures = [{ tests: ["AppTests/a()", "AppTests/b()"], message: "Crash: App at x", location: null }];

    assert.match((await call(failed({ failed: 2, failures }))).text, /These 2 tests were running when the process crashed\. Call get_device_logs/);
  });

  test("points to the crash report when the app crashed during a UI test", async () => {
    const failures = [{ tests: ["AppUITests/LoginTests/testOpen"], message: "com.example.App crashed", location: null }];

    assert.match((await call(failed({ failed: 1, failures }))).text, /This test was running when the process crashed\. Call get_device_logs/);
  });

  test("explains runs without results", async () => {
    const none = { passed: 0, failed: 0, skipped: 0, failures: [] };
    const log = { ...EMPTY_LOG, tail: ["xcodebuild: error: Scheme SampleApp is not currently configured for the test action."] };

    assert.match((await call({ outcome: { report: none } }, { onlyTesting: ["AppTests/x"] })).text, /No test matched onlyTesting/);
    assert.match((await call({ outcome: { report: none } })).text, /contains no tests/);
    assert.match((await call({ outcome: { succeeded: false, report: null, log } })).text, /has no tests to run\. Add a test target/);
    assert.match((await call({ outcome: { succeeded: false, report: null } })).text, /^Build failed/);
    assert.match((await call({ outcome: { succeeded: false, timedOut: true, report: null } })).text, /timed out after 17\.9s/);
    assert.match((await call(failed({}))).text, /but no test failed/);
  });

  test("refuses a locked iPhone, also when it locked while waiting in line", async () => {
    const before = await call({ locked: [true] });
    const after = await call({ locked: [false, true], waitedMs: 5_000 });

    assert.match(before.text, /^Device locked\. Unlock/);
    assert.deepEqual(before.events, []);
    assert.match(after.text, /^Device locked\. Unlock/);
    assert.deepEqual(after.events, ["acquire", "release"]);
    assert.equal(after.requests.length, 0);
  });
});

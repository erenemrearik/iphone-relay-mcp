import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { isRelayError } from "../errors.ts";
import type { ExecOptions, ExecResult } from "../utils/exec.ts";
import { XcodeTest } from "./xcodeTest.ts";

const PROJECT = fileURLToPath(new URL("./__fixtures__/SampleApp/SampleApp.xcodeproj", import.meta.url));
const RESULTS = readFileSync(new URL("./__fixtures__/xcresult/tests-failed.physical.json", import.meta.url), "utf8");
const REQUEST = { projectPath: PROJECT, scheme: "SampleApp", udid: "00008110-000A11112222801E", derivedDataRoot: "/dd", timeoutMs: 1000 };

const result = (overrides: Partial<ExecResult>): ExecResult => ({
  command: "", args: [], exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false,
  stderrTruncated: false, timedOut: false, aborted: false, durationMs: 5, ...overrides,
});

function fakeRun(build: Partial<ExecResult>, results: Partial<ExecResult>) {
  const calls: { command: string; args: readonly string[] }[] = [];
  const run = async (command: string, args: readonly string[], _options: ExecOptions): Promise<ExecResult> => {
    calls.push({ command, args });
    return result(command === "xcodebuild" ? build : results);
  };
  return { calls, run };
}

describe("XcodeTest", () => {
  test("runs the selected tests, reads the result bundle and removes it", async () => {
    const { calls, run } = fakeRun({ exitCode: 65 }, { stdout: RESULTS });

    const outcome = await new XcodeTest({ run }).test({ ...REQUEST, onlyTesting: ["AppTests/adds()"] });

    assert.equal(outcome.succeeded, false);
    assert.equal(outcome.report?.failed, 2);
    const args = calls[0]?.args ?? [];
    const bundle = args[args.indexOf("-resultBundlePath") + 1] ?? "";
    assert.deepEqual(args.slice(-4), ["-collect-test-diagnostics", "never", "-only-testing:AppTests/adds()", "test"]);
    assert.deepEqual(calls[1], { command: "xcrun", args: ["xcresulttool", "get", "test-results", "tests", "--path", bundle] });
    assert.equal(existsSync(dirname(bundle)), false);
  });

  test("has no report when the results cannot be read", async () => {
    for (const results of [{ exitCode: 1 }, { stdout: "not json" }]) {
      const outcome = await new XcodeTest({ run: fakeRun({ exitCode: 65 }, results).run }).test(REQUEST);
      assert.equal(outcome.report, null);
    }
  });

  test("does not read results after a timeout", async () => {
    const { calls, run } = fakeRun({ exitCode: null, timedOut: true }, {});

    const outcome = await new XcodeTest({ run }).test(REQUEST);

    assert.equal(outcome.timedOut, true);
    assert.equal(calls.length, 1);
  });

  test("throws when cancelled and rejects identifiers xcodebuild would misread", async () => {
    const cancelledRun = new XcodeTest({ run: fakeRun({ aborted: true }, {}).run });
    await assert.rejects(cancelledRun.test(REQUEST), (e: unknown) => isRelayError(e, "build_failed"));

    const { calls, run } = fakeRun({}, {});
    for (const id of ["@/etc/passwd", "-scheme", ""]) {
      await assert.rejects(new XcodeTest({ run }).test({ ...REQUEST, onlyTesting: [id] }), (e: unknown) => isRelayError(e, "invalid_input"));
    }
    assert.equal(calls.length, 0);
  });
});

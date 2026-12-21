import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { formatFailures, isCrash, parseTestResults } from "./testResults.ts";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/xcresult/${name}.physical.json`, import.meta.url), "utf8"));

const failure = (index: number) => ({
  nodeType: "Test Case",
  result: "Failed",
  nodeIdentifierURL: `test://com.apple.xcode/App/AppTests/Suite/test${String(index)}`,
  children: [{ nodeType: "Failure Message", name: `message ${String(index)}` }],
});

describe("parseTestResults", () => {
  test("keeps the failing Swift Testing and XCTest cases from a real run", () => {
    const report = parseTestResults(fixture("tests-failed"));

    assert.ok(report !== null);
    assert.deepEqual([report.passed, report.failed, report.skipped], [2, 2, 1]);
    assert.equal(
      formatFailures(report, "/Users/dev/SampleApp"),
      [
        "SampleAppTests/failsOnPurpose()",
        "  SampleAppTests/SampleAppTests.swift:5: Expectation failed: total == 42",
        "  total → 41: total should be 42",
        "",
        "SampleAppTests/LegacyTests/testFails",
        '  SampleAppTests/SampleAppTests.swift:9: XCTAssertEqual failed: ("a") is not equal to ("b") - letters differ',
      ].join("\n"),
    );
  });

  test("reports a crash once for all tests that were running", () => {
    const report = parseTestResults(fixture("tests-crashed"));

    assert.equal(report?.failed, 5);
    assert.equal(report?.failures.length, 2);
    const crash = report?.failures[0];
    assert.match(crash?.message ?? "", /^Crash: SampleApp at /);
    assert.deepEqual(crash?.tests, [
      "SampleAppTests/param(n:) [2]",
      "SampleAppTests/failsOnPurpose()",
      "SampleAppTests/crashes()",
      "SampleAppTests/adds()",
    ]);
  });

  test("reads UI tests, including one whose app crashed", () => {
    const report = parseTestResults(fixture("tests-ui"));

    assert.ok(report !== null);
    assert.deepEqual([report.passed, report.failed, report.skipped], [1, 2, 0]);
    assert.deepEqual(report.failures.map(isCrash), [true, false]);
    assert.match(
      formatFailures(report, "/Users/dev/SampleApp"),
      /^SampleAppUITests\/LaunchUITests\/testAppCrash\n {2}dev\.iphonerelay\.SampleApp crashed\n\nSampleAppUITests\/LaunchUITests\/testMissingButton\n {2}SampleAppUITests\/SampleAppUITests\.swift:12: Failed to tap "Sign in" Button/,
    );
  });

  test("does not take an assertion message for a crash", () => {
    const location = { file: "/p/A.swift", line: 1 };

    assert.equal(isCrash({ tests: ["A/b"], message: "app crashed", location }), false);
    assert.equal(isCrash({ tests: ["A/b"], message: "The server crashed", location: null }), false);
  });

  test("tells an empty run from an unreadable document", () => {
    assert.deepEqual(parseTestResults(fixture("tests-none")), { passed: 0, failed: 0, skipped: 0, failures: [] });
    assert.equal(parseTestResults({ error: "x" }), null);
  });

  test("keeps failures without a message and failures of a bundle that never started", () => {
    const report = parseTestResults({
      testNodes: [
        { ...failure(1), children: [] },
        { nodeType: "Unit test bundle", name: "AppTests", result: "Failed", children: [{ nodeType: "Failure Message", name: "Could not launch" }] },
      ],
    });

    assert.deepEqual(report?.failures.map((f) => [f.tests[0], f.message]), [
      ["AppTests/Suite/test1", "Failed without a message."],
      ["AppTests", "Could not launch"],
    ]);
  });

  test("shortens paths below /tmp, which Xcode reports without /private", () => {
    const report = { passed: 0, failed: 1, skipped: 0, failures: [{ tests: ["A/b"], message: "m", location: { file: "/tmp/app/T.swift", line: 1 } }] };

    assert.equal(formatFailures(report, "/private/tmp/app"), "A/b\n  T.swift:1: m");
    assert.equal(formatFailures(report, "/Users/dev/app"), "A/b\n  /tmp/app/T.swift:1: m");
  });

  test("limits long results and says what was left out", () => {
    const report = parseTestResults({ testNodes: Array.from({ length: 25 }, (_, index) => failure(index)) });

    assert.ok(report !== null);
    const text = formatFailures(report, "/p");
    assert.match(text, /5 more failures omitted/);
    assert.doesNotMatch(text, /message 20/);
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { formatTrimmedLog, trimBuildLog } from "./logTrimmer.ts";

const PROJECT_DIR = "/Users/dev/SampleApp";
const log = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/xcodebuild/${name}-failure.log`, import.meta.url), "utf8");

describe("trimBuildLog on real Xcode 27.2 failures", () => {
  test("keeps each compiler error once, with relative paths and source context", () => {
    const trimmed = trimBuildLog(log("compile"), { projectDir: PROJECT_DIR });

    assert.equal(trimmed.category, "compile");
    assert.deepEqual(
      trimmed.diagnostics.map((d) => `${d.location}: ${d.message}`),
      [
        "SampleApp/Other.swift:5:12: cannot find 'missingThing' in scope",
        "SampleApp/Broken.swift:7:26: cannot convert value of type 'String' to specified type 'Int'",
        "SampleApp/Broken.swift:8:16: cannot find 'undefinedHelper' in scope",
      ],
    );
    assert.ok(trimmed.diagnostics[0]?.context.some((line) => line.includes("return missingThing")));
    assert.ok(trimmed.diagnostics.every((d) => d.context.length <= 8));
  });

  test("cuts a compile failure log by more than 90 percent", () => {
    const raw = log("compile");

    const output = formatTrimmedLog(trimBuildLog(raw, { projectDir: PROJECT_DIR }));

    assert.ok(output.length < raw.length * 0.1, `output is ${String(output.length)} of ${String(raw.length)} chars`);
    assert.doesNotMatch(output, /swift-frontend|Failed frontend command|SwiftExplicitDependency/);
  });

  test("reports the undefined symbol and drops linker warnings", () => {
    const trimmed = trimBuildLog(log("link"), { projectDir: PROJECT_DIR });

    assert.equal(trimmed.category, "link");
    const text = formatTrimmedLog(trimmed);
    assert.match(text, /Undefined symbols for architecture arm64/);
    assert.match(text, /"_iphone_relay_missing_symbol", referenced from:/);
    assert.match(text, /linker command failed/);
    assert.doesNotMatch(text, /CoreAudioTypes|ld: warning/);
  });

  test("classifies a signing failure and adds the fix", () => {
    const trimmed = trimBuildLog(log("signing"), { projectDir: PROJECT_DIR });

    assert.equal(trimmed.category, "signing");
    assert.match(trimmed.diagnostics[0]?.message ?? "", /requires a development team/);
    assert.match(formatTrimmedLog(trimmed), /Signing & Capabilities/);
  });

  test("reports a missing scheme as a configuration error", () => {
    const trimmed = trimBuildLog(log("scheme"), { projectDir: PROJECT_DIR });

    assert.equal(trimmed.category, "config");
    assert.match(trimmed.diagnostics[0]?.message ?? "", /does not contain a scheme named "Nope"/);
  });
});

describe("trimBuildLog edge cases", () => {
  test("caps the number of diagnostics and counts the rest", () => {
    const raw = Array.from({ length: 30 }, (_, i) => `/Users/dev/SampleApp/A.swift:${String(i + 1)}:1: error: problem ${String(i)}`).join("\n");

    const trimmed = trimBuildLog(raw, { projectDir: PROJECT_DIR, maxDiagnostics: 20 });

    assert.equal(trimmed.diagnostics.length, 20);
    assert.equal(trimmed.omitted, 10);
    assert.match(formatTrimmedLog(trimmed), /10 more errors omitted/);
  });

  test("falls back to the last lines when no error pattern matches", () => {
    const raw = ["noise 1", "noise 2", "Something odd happened", "** BUILD FAILED **"].join("\n");

    const trimmed = trimBuildLog(raw, { projectDir: PROJECT_DIR });

    assert.equal(trimmed.category, "unknown");
    assert.deepEqual(trimmed.tail.slice(-2), ["Something odd happened", "** BUILD FAILED **"]);
  });

  test("keeps clang-style diagnostics with a caret line", () => {
    const raw = [
      "/Users/dev/SampleApp/Legacy.m:10:5: error: use of undeclared identifier 'foo'",
      "   10 |     foo();",
      "      |     ^",
      "1 error generated.",
    ].join("\n");

    const trimmed = trimBuildLog(raw, { projectDir: PROJECT_DIR });

    assert.deepEqual(trimmed.diagnostics[0]?.context, ["   10 |     foo();", "      |     ^"]);
  });

  test("leaves paths outside the project absolute", () => {
    const raw = "/Users/dev/Other/Shared.swift:1:1: error: boom";

    const trimmed = trimBuildLog(raw, { projectDir: PROJECT_DIR });

    assert.equal(trimmed.diagnostics[0]?.location, "/Users/dev/Other/Shared.swift:1:1");
  });

  test("keeps the reason under a package resolution failure", () => {
    const trimmed = trimBuildLog(log("package"), { projectDir: "/Users/dev/Pkg" });

    assert.equal(trimmed.category, "package");
    assert.equal(trimmed.diagnostics.length, 1);
    assert.equal(trimmed.diagnostics[0]?.message, "xcodebuild: Could not resolve package dependencies:");
    assert.ok(trimmed.diagnostics[0]?.context.some((line) => line.includes("MissingKit")));
    assert.match(formatTrimmedLog(trimmed), /Hint: .*package/i);
  });

  test("explains a missing destination without listing every simulator", () => {
    const trimmed = trimBuildLog(log("destination"), { projectDir: PROJECT_DIR });
    const context = trimmed.diagnostics[0]?.context ?? [];

    assert.equal(trimmed.category, "device");
    assert.ok(context.some((line) => line.includes("could not be found")));
    assert.ok(context.every((line) => !line.includes("platform:iOS Simulator")));
    assert.ok(context.length <= 10);
    assert.match(formatTrimmedLog(trimmed), /list_devices/);
  });

  test("keeps two undefined-symbol blocks that name different symbols", () => {
    const block = (symbol: string) => [
      "Undefined symbols for architecture arm64:",
      `  "_${symbol}", referenced from:`,
      "      main in main.o",
    ];
    const raw = [...block("first_missing"), "", ...block("second_missing"), "", ...block("first_missing")].join("\n");

    const trimmed = trimBuildLog(raw, { projectDir: PROJECT_DIR });

    assert.equal(trimmed.diagnostics.length, 2);
  });
});

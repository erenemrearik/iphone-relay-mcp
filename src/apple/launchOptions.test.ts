import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isRelayError } from "../errors.ts";
import { launchArgs } from "./launchOptions.ts";

const APP = "dev.iphonerelay.SampleApp";

describe("launchArgs", () => {
  test("is only the bundle id without options", () => {
    assert.deepEqual(launchArgs(APP), [APP]);
    assert.deepEqual(launchArgs(APP, { arguments: [], environment: {} }), [APP]);
  });

  test("puts devicectl options before the bundle id and app arguments after --", () => {
    const args = launchArgs(APP, {
      arguments: ["-AppleLanguages", "(tr)", "--terminate-existing"],
      environment: { API: "https://staging.example.com", EMPTY: "" },
      openUrl: "sample://item/42?x=1",
    });

    assert.deepEqual(args, [
      "--environment-variables", '{"API":"https://staging.example.com","EMPTY":""}',
      "--payload-url", "sample://item/42?x=1",
      APP,
      "--", "-AppleLanguages", "(tr)", "--terminate-existing",
    ]);
  });

  test("rejects values that cannot be passed safely", () => {
    const invalid = (e: unknown): boolean => isRelayError(e, "invalid_input");

    assert.throws(() => launchArgs(APP, { arguments: ["a\0b"] }), invalid);
    assert.throws(() => launchArgs(APP, { environment: { "A B": "1" } }), invalid);
    assert.throws(() => launchArgs(APP, { environment: { A: "\0" } }), invalid);
    for (const openUrl of ["--console", "item/42", "sample://a b", "sample:"]) {
      assert.throws(() => launchArgs(APP, { openUrl }), invalid, openUrl);
    }
  });
});

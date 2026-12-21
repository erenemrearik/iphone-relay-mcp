import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { isRelayError } from "../errors.ts";
import { resolveInside } from "./pathSafety.ts";

const ROOT = "/Users/me/.iphone-relay";
const outside = (e: unknown): boolean => isRelayError(e, "invalid_input");

describe("resolveInside", () => {
  test("returns an absolute path for files and folders under the root", () => {
    assert.equal(resolveInside(ROOT, "lock.json"), `${ROOT}/lock.json`);
    assert.equal(resolveInside(ROOT, "DerivedData", "App-1234abcd"), `${ROOT}/DerivedData/App-1234abcd`);
  });

  test("accepts roots with spaces, non-ASCII letters, a trailing slash or a relative path", () => {
    assert.equal(resolveInside("/Volumes/Dış Disk/relay/", "lock.json"), "/Volumes/Dış Disk/relay/lock.json");
    assert.equal(resolveInside("relay", "lock.json"), join(resolve("relay"), "lock.json"));
    assert.equal(resolveInside("/", "lock.json"), "/lock.json");
  });

  test("accepts names that only look like a parent reference", () => {
    assert.equal(resolveInside(ROOT, "..lock"), `${ROOT}/..lock`);
    assert.equal(resolveInside(ROOT, "a", "..", "lock.json"), `${ROOT}/lock.json`);
  });

  test("rejects anything that is not below the root", () => {
    for (const segments of [[".."], ["..", "other"], ["a", "..", "..", "other"], ["/etc"], ["."], [""], []]) {
      assert.throws(() => resolveInside(ROOT, ...segments), outside, JSON.stringify(segments));
    }
  });

  test("rejects a sibling that shares the root's prefix", () => {
    assert.throws(() => resolveInside(ROOT, "..", ".iphone-relay-other", "lock.json"), outside);
  });

  test("does not put the paths in the error message", () => {
    assert.throws(
      () => resolveInside(ROOT, "..", "secret-name"),
      (e: unknown) => e instanceof Error && !e.message.includes("secret-name") && !e.message.includes("/Users/me"),
    );
  });
});

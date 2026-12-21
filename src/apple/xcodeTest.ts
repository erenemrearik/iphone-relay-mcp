import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayError } from "../errors.ts";
import { run } from "../utils/exec.ts";
import { assertUdid, type Runner } from "./devicectl.ts";
import { BuildLogTrimmer, type TrimmedLog } from "./logTrimmer.ts";
import { parseTestResults, type TestReport } from "./testResults.ts";
import { assertName, BUILD_OUTPUT_CHARS, buildArgs, cancelled, derivedDataPath, resolveProject } from "./xcodebuild.ts";

const RESULTS_TIMEOUT_MS = 2 * 60_000;
/** The results of a suite with thousands of tests run to several megabytes. */
const RESULTS_OUTPUT_CHARS = 64 * 1024 * 1024;
/** `Target`, `Target/Class` or `Target/Class/test`. A leading "@" would make xcodebuild read a file. */
export const TEST_IDENTIFIER = /^[^-@\s\x00-\x1f\x7f][^\x00-\x1f\x7f]{0,299}$/;

export interface TestRequest {
  readonly projectPath: string;
  readonly scheme: string;
  readonly udid: string;
  readonly onlyTesting?: readonly string[];
  readonly timeoutMs: number;
  readonly derivedDataRoot?: string;
  readonly signal?: AbortSignal;
}

export interface TestOutcome {
  readonly succeeded: boolean;
  readonly timedOut: boolean;
  /** Null when Xcode wrote no readable results, for example because the build failed. */
  readonly report: TestReport | null;
  readonly log: TrimmedLog;
  readonly projectDir: string;
  readonly durationMs: number;
}

/** Builds a scheme's tests, runs them on one device and reads the result bundle. */
export class XcodeTest {
  readonly #run: Runner;

  constructor(options: { readonly run?: Runner } = {}) {
    this.#run = options.run ?? run;
  }

  async test(request: TestRequest): Promise<TestOutcome> {
    assertName("scheme", request.scheme);
    assertUdid(request.udid);
    const only = request.onlyTesting ?? [];
    if (!only.every((id) => TEST_IDENTIFIER.test(id))) {
      throw new RelayError("invalid_input", "onlyTesting entries must look like AppTests/LoginTests/testEmpty.");
    }
    const project = await resolveProject(request.projectPath);
    const derivedData = derivedDataPath(project.path, request.derivedDataRoot);
    const dir = await mkdtemp(join(tmpdir(), "iphone-relay-"));
    try {
      const bundle = join(dir, "tests.xcresult");
      const trimmer = new BuildLogTrimmer({ projectDir: project.dir });
      const args = [
        ...buildArgs(project, request.scheme, request.udid, "Debug", derivedData),
        "-resultBundlePath", bundle,
        // The default collects a sysdiagnose from the phone after a failure: slow and personal.
        "-collect-test-diagnostics", "never",
        ...only.map((id) => `-only-testing:${id}`),
        "test",
      ];
      const result = await this.#run("xcodebuild", args, {
        timeoutMs: request.timeoutMs,
        cwd: project.dir,
        maxOutputChars: BUILD_OUTPUT_CHARS,
        onStdoutLine: (line) => trimmer.push(line),
        onStderrLine: (line) => trimmer.push(line),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (result.aborted) throw cancelled(request.signal);
      return {
        succeeded: result.exitCode === 0 && !result.timedOut,
        timedOut: result.timedOut,
        report: result.timedOut ? null : await this.#readResults(bundle, request.signal),
        log: trimmer.finish(),
        projectDir: project.dir,
        durationMs: result.durationMs,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async #readResults(bundle: string, signal?: AbortSignal): Promise<TestReport | null> {
    const result = await this.#run("xcrun", ["xcresulttool", "get", "test-results", "tests", "--path", bundle], {
      timeoutMs: RESULTS_TIMEOUT_MS,
      maxOutputChars: RESULTS_OUTPUT_CHARS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (result.aborted) throw cancelled(signal);
    if (result.exitCode !== 0) return null;
    try {
      return parseTestResults(JSON.parse(result.stdout));
    } catch {
      return null;
    }
  }
}

import { relative, isAbsolute } from "node:path";
import { z } from "zod";
import { clipText } from "../utils/text.ts";

/** Reads `xcrun xcresulttool get test-results tests` and keeps only what helps to fix a failure. */

const MAX_FAILURES = 20;
const MAX_TESTS_PER_FAILURE = 10;
const MAX_MESSAGE_CHARS = 600;

export interface TestFailure {
  /** Identifiers in the form `-only-testing` accepts, for example `AppTests/LoginTests/testEmpty`. */
  readonly tests: readonly string[];
  readonly message: string;
  readonly location: { readonly file: string; readonly line: number } | null;
}

export interface TestReport {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly failures: readonly TestFailure[];
}

interface TestNode {
  readonly name?: string | undefined;
  readonly nodeType?: string | undefined;
  readonly nodeIdentifierURL?: string | undefined;
  readonly result?: string | undefined;
  readonly sourceLocation?: { readonly filePath?: string | undefined; readonly lineNumber?: number | undefined } | undefined;
  readonly children?: readonly TestNode[] | undefined;
}

const nodeSchema: z.ZodType<TestNode> = z.lazy(() =>
  z.object({
    name: z.string().optional(),
    nodeType: z.string().optional(),
    nodeIdentifierURL: z.string().optional(),
    result: z.string().optional(),
    sourceLocation: z.object({ filePath: z.string().optional(), lineNumber: z.number().optional() }).optional(),
    children: z.array(nodeSchema).optional(),
  }),
);
const resultsSchema = z.object({ testNodes: z.array(nodeSchema) });

/** Null when the document is not a test result; a report with zero tests when nothing ran. */
export function parseTestResults(document: unknown): TestReport | null {
  const parsed = resultsSchema.safeParse(document);
  if (!parsed.success) return null;
  const cases = parsed.data.testNodes.flatMap(testCases);
  const count = (...results: string[]): number => cases.filter((node) => results.includes(node.result ?? "")).length;
  return {
    passed: count("Passed", "Expected Failure"),
    failed: count("Failed"),
    skipped: count("Skipped"),
    failures: groupByMessage(parsed.data.testNodes.flatMap((node) => failuresOf(node, node.name ?? "unknown test"))),
  };
}

function testCases(node: TestNode): TestNode[] {
  return node.nodeType === "Test Case" ? [node] : (node.children ?? []).flatMap(testCases);
}

/** Failure messages also hang off arguments, repetitions, and bundles that never started. */
function failuresOf(node: TestNode, owner: string): TestFailure[] {
  if (node.nodeType === "Failure Message") {
    const { filePath, lineNumber } = node.sourceLocation ?? {};
    const location = filePath === undefined || lineNumber === undefined ? null : { file: filePath, line: lineNumber };
    return [{ tests: [owner], message: node.name ?? "Failed without a message.", location }];
  }
  if (node.result === "Passed" || node.result === "Skipped" || node.result === "Expected Failure") return [];
  const name = node.nodeType === "Arguments" ? `${owner} [${node.name ?? "?"}]` : (identifierOf(node) ?? owner);
  const failures = (node.children ?? []).flatMap((child) => failuresOf(child, name));
  if (failures.length > 0 || node.nodeType !== "Test Case" || node.result !== "Failed") return failures;
  return [{ tests: [name], message: "Failed without a message.", location: null }];
}

/** `test://com.apple.xcode/<project>/<target>/<suite>/<test>` without the project. */
function identifierOf(node: TestNode): string | null {
  const path = /^test:\/\/[^/]+\/[^/]+\/([^?]+)/.exec(node.nodeIdentifierURL ?? "")?.[1];
  if (path === undefined) return null;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** One crash fails every test that was running, with the same message; report it once. */
function groupByMessage(failures: readonly TestFailure[]): TestFailure[] {
  const groups = new Map<string, TestFailure>();
  for (const failure of failures) {
    const key = JSON.stringify([failure.message, failure.location]);
    const known = groups.get(key);
    groups.set(key, known === undefined ? failure : { ...known, tests: [...new Set([...known.tests, ...failure.tests])] });
  }
  return [...groups.values()];
}

/** Xcode reports `Crash: App at f()` for a crash in unit tests and `com.example.App crashed` in UI tests. */
export function isCrash(failure: TestFailure): boolean {
  return failure.location === null && /^Crash: |^\S+ crashed$/.test(failure.message);
}

export function formatFailures(report: TestReport, projectDir: string): string {
  const shown = report.failures.slice(0, MAX_FAILURES).map((failure) => formatFailure(failure, projectDir));
  const omitted = report.failures.length - shown.length;
  return [...shown, ...(omitted > 0 ? [`... ${String(omitted)} more failures omitted.`] : [])].join("\n\n");
}

function formatFailure(failure: TestFailure, projectDir: string): string {
  const tests = failure.tests.slice(0, MAX_TESTS_PER_FAILURE);
  const more = failure.tests.length - tests.length;
  const where = failure.location === null ? "" : `${shortPath(failure.location.file, projectDir)}:${String(failure.location.line)}: `;
  return [
    ...tests,
    ...(more > 0 ? [`... and ${String(more)} more tests`] : []),
    ...clipText(`${where}${failure.message}`, MAX_MESSAGE_CHARS).split("\n").map((line) => `  ${line}`),
  ].join("\n");
}

function shortPath(file: string, projectDir: string): string {
  // Xcode writes /tmp and /var paths without the /private they really have on macOS.
  const plain = (path: string): string => path.replace(/^\/private(?=\/(?:tmp|var)\/)/, "");
  const path = relative(plain(projectDir), plain(file));
  return path.startsWith("..") || isAbsolute(path) ? file : path;
}

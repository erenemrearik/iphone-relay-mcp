/**
 * Smart Log Trimmer: reduces an `xcodebuild` log (often thousands of lines) to the errors an
 * agent needs to fix the build. It works line by line, so it can consume a streamed build without
 * holding the whole log in memory. Patterns are checked against real Xcode 27.2 failure logs in
 * __fixtures__/xcodebuild.
 */

export type FailureCategory = "signing" | "link" | "compile" | "package" | "device" | "config" | "unknown";

export interface Diagnostic {
  /** `path:line:column`, relative to the project directory when inside it; null if unlocated. */
  readonly location: string | null;
  readonly message: string;
  /** Source excerpt from the compiler, or the symbol lines of a linker error. */
  readonly context: readonly string[];
}

export interface TrimmedLog {
  readonly category: FailureCategory;
  readonly diagnostics: readonly Diagnostic[];
  /** Diagnostics dropped beyond `maxDiagnostics`. */
  readonly omitted: number;
  /** Last non-empty lines, used when no diagnostic was recognized. */
  readonly tail: readonly string[];
  readonly inputLines: number;
}

export interface TrimOptions {
  readonly projectDir: string | undefined;
  readonly maxDiagnostics?: number;
}

const DEFAULT_MAX_DIAGNOSTICS = 20;
const MAX_CONTEXT_LINES = 8;
const MAX_LINKER_LINES = 10;
const MAX_TOOL_LINES = 10;
const TAIL_LINES = 30;
/** Bounds the dedupe set on huge logs; past it, repeats may be counted as omitted. */
const MAX_SEEN_KEYS = 2_000;

const LOCATED_ERROR = /^(\/[^:]+):(\d+):(\d+): (?:fatal )?error: (.+)$/;
const CONTEXT_LINE = /^\s*(?:\d+\s*)?\|/;
const UNDEFINED_SYMBOLS = /^Undefined symbols for architecture \S+:$/;
const LINKER_ERROR = /^ld: (?!warning)(.+)$/;
const TOOL_ERROR = /(?:^|: )(?:([\w.-]+): )?error: (.+)$/;
const SIGNING = /signing|development team|provisioning profile|no profiles for|no account for team|certificate/i;
const PACKAGE = /resolve package|package resolution|package\.resolved|package dependencies/i;
const DEVICE = /destination|device matching|ineligible|developer mode/i;
const CONFIG = /scheme|-list|does not exist|no such file or directory|workspace|xcodeproj/i;
/** A destination entry such as `{ platform:iOS Simulator, id:..., name:iPhone 17 }`. */
const DESTINATION_ENTRY = /^\s*\{.*\}\s*$/;

const CATEGORY_PRIORITY: readonly FailureCategory[] = ["signing", "link", "compile", "package", "device", "config", "unknown"];

const HINTS: Readonly<Record<FailureCategory, string | null>> = {
  signing: "Open the project in Xcode once, choose a team under Signing & Capabilities, then retry.",
  link: "Check that every referenced symbol's framework or library is linked to the target.",
  compile: null,
  package:
    "Swift Package resolution failed. Check network access and the package URLs and versions; `xcodebuild -resolvePackageDependencies` shows the full error.",
  device:
    "Xcode could not use the iPhone. Check that it is connected, unlocked, trusted and has Developer Mode on, then call list_devices.",
  config: "Check the project path and scheme name (run `xcodebuild -list` on the project).",
  unknown: null,
};

interface OpenDiagnostic {
  readonly kind: "located" | "linker" | "tool";
  readonly category: FailureCategory;
  readonly diagnostic: Diagnostic;
  readonly context: string[];
}

export class BuildLogTrimmer {
  readonly #projectDir: string | undefined;
  readonly #maxDiagnostics: number;
  readonly #diagnostics: Diagnostic[] = [];
  readonly #seen = new Set<string>();
  readonly #categories = new Set<FailureCategory>();
  readonly #tail: string[] = [];
  #open: OpenDiagnostic | null = null;
  #omitted = 0;
  #inputLines = 0;

  constructor(options: TrimOptions) {
    this.#projectDir = options.projectDir === undefined ? undefined : withoutPrivate(options.projectDir).replace(/\/+$/, "");
    this.#maxDiagnostics = options.maxDiagnostics ?? DEFAULT_MAX_DIAGNOSTICS;
  }

  push(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    this.#inputLines += 1;
    if (line.trim() !== "") {
      this.#tail.push(line);
      if (this.#tail.length > TAIL_LINES) this.#tail.shift();
    }
    if (this.#continueOpen(line)) return;
    this.#start(line);
  }

  finish(): TrimmedLog {
    this.#closeOpen();
    const category = CATEGORY_PRIORITY.find((candidate) => this.#categories.has(candidate)) ?? "unknown";
    return {
      category,
      diagnostics: [...this.#diagnostics],
      omitted: this.#omitted,
      tail: [...this.#tail],
      inputLines: this.#inputLines,
    };
  }

  /** Returns true when the line belongs to the diagnostic being collected. */
  #continueOpen(line: string): boolean {
    const open = this.#open;
    if (open === null) return false;
    if (open.kind === "tool") return this.#continueTool(open, line);
    const belongs =
      open.kind === "located"
        ? CONTEXT_LINE.test(line) && open.context.length < MAX_CONTEXT_LINES
        : /^\s+\S/.test(line) && open.context.length < MAX_LINKER_LINES;
    if (belongs) {
      open.context.push(line);
      return true;
    }
    this.#closeOpen();
    // Overflowing compiler context must never be read as a new diagnostic.
    return CONTEXT_LINE.test(line);
  }

  /**
   * Indented lines (and blank lines between them) under an unlocated tool error carry its reason:
   * the failing git command of a package resolution, or why a destination is ineligible.
   */
  #continueTool(open: OpenDiagnostic, line: string): boolean {
    if (line.trim() === "") return true;
    if (!/^\s/.test(line)) {
      this.#closeOpen();
      return false;
    }
    const text = line.trim();
    const useful = DESTINATION_ENTRY.test(text) ? /\berror:/.test(text) : !text.endsWith(":");
    if (useful && open.context.length < MAX_TOOL_LINES) open.context.push(text);
    return true;
  }

  #start(line: string): void {
    if (CONTEXT_LINE.test(line) || /\bwarning: /.test(line)) return;
    const located = LOCATED_ERROR.exec(line);
    if (located !== null) {
      const [, file = "", row = "", column = "", message = ""] = located;
      this.#openDiagnostic("located", `${this.#relative(file)}:${row}:${column}`, message, "compile");
      return;
    }
    if (UNDEFINED_SYMBOLS.test(line)) {
      this.#openDiagnostic("linker", null, line, "link");
      return;
    }
    const linker = LINKER_ERROR.exec(line);
    if (linker !== null) {
      this.#add({ location: null, message: `ld: ${linker[1] ?? ""}`, context: [] }, "link");
      return;
    }
    const tool = TOOL_ERROR.exec(line);
    if (tool !== null) {
      const [, source, message = ""] = tool;
      this.#openDiagnostic("tool", null, source === undefined ? message : `${source}: ${message}`, classify(source, message));
    }
  }

  #openDiagnostic(kind: OpenDiagnostic["kind"], location: string | null, message: string, category: FailureCategory): void {
    this.#closeOpen();
    this.#open = { kind, category, diagnostic: { location, message, context: [] }, context: [] };
  }

  #closeOpen(): void {
    const open = this.#open;
    if (open === null) return;
    this.#open = null;
    this.#add({ ...open.diagnostic, context: [...open.context] }, open.category);
  }

  #add(diagnostic: Diagnostic, category: FailureCategory): void {
    // Linker blocks share one header line, so the first symbol line tells them apart.
    const key = `${diagnostic.location ?? ""}|${diagnostic.message}|${diagnostic.location === null ? (diagnostic.context[0] ?? "") : ""}`;
    if (this.#seen.has(key)) return;
    if (this.#seen.size < MAX_SEEN_KEYS) this.#seen.add(key);
    this.#categories.add(category);
    if (this.#diagnostics.length >= this.#maxDiagnostics) {
      this.#omitted += 1;
      return;
    }
    this.#diagnostics.push(diagnostic);
  }

  #relative(file: string): string {
    if (this.#projectDir === undefined) return file;
    const normalized = withoutPrivate(file);
    const prefix = `${this.#projectDir}/`;
    return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : file;
  }
}

/** Convenience wrapper for a complete log. */
export function trimBuildLog(log: string, options: TrimOptions): TrimmedLog {
  const trimmer = new BuildLogTrimmer(options);
  log.split("\n").forEach((line) => trimmer.push(line));
  return trimmer.finish();
}

/** Renders a trimmed log as compact text for the agent. */
export function formatTrimmedLog(trimmed: TrimmedLog, options: { offline?: boolean } = {}): string {
  if (trimmed.diagnostics.length === 0) {
    return [
      "Build failed, but no error lines were recognized. Last lines of the log:",
      ...trimmed.tail.map((line) => `  ${line}`),
    ].join("\n");
  }
  const total = trimmed.diagnostics.length + trimmed.omitted;
  const blocks = trimmed.diagnostics.map((d) =>
    [d.location === null ? d.message : `${d.location}: error: ${d.message}`, ...d.context].join("\n"),
  );
  const hint = options.offline && trimmed.category === "device"
    ? "Check the selected destination and available devices on the Mac that produced this log."
    : HINTS[trimmed.category];
  const label = options.offline ? "Diagnostics" : "Build failed";
  return [
    `${label} (${trimmed.category}): ${String(total)} error${total === 1 ? "" : "s"}.`,
    "",
    blocks.join("\n\n"),
    ...(trimmed.omitted > 0 ? ["", `... ${String(trimmed.omitted)} more errors omitted.`] : []),
    ...(hint === null ? [] : ["", `Hint: ${hint}`]),
  ].join("\n");
}

function classify(source: string | undefined, message: string): FailureCategory {
  if (SIGNING.test(message)) return "signing";
  if (/linker command failed/.test(message)) return "link";
  if (PACKAGE.test(message)) return "package";
  if (DEVICE.test(message)) return "device";
  if (source === "xcodebuild" || CONFIG.test(message)) return "config";
  return "compile";
}

function withoutPrivate(path: string): string {
  return path.startsWith("/private/") ? path.slice("/private".length) : path;
}

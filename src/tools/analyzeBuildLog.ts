import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { BuildLogTrimmer, formatTrimmedLog } from "../apple/logTrimmer.ts";
import { clipLine } from "../utils/text.ts";
import { errorText, textResult, type ToolResult } from "./result.ts";

export const logInput = z.object({
  log: z.string().min(1).max(1_048_576).describe(
    "Plain xcodebuild output for one build, up to 1,048,576 characters. Paste text, not a path or URL. Redact secrets first.",
  ),
  projectDir: z.string().max(1024).regex(/^\/[^\r\n\0]*$/).optional().describe(
    "Optional absolute Mac project directory to strip from diagnostic paths. Omit to keep original paths.",
  ),
  maxDiagnostics: z.number().int().min(1).max(20).default(10).describe("Maximum unique errors to show (default 10, range 1–20)."),
});

/** A failed build is a successful analysis. Never infer failure just from a partial log. */
export function analyzeBuildLog(input: z.output<typeof logInput>): ToolResult {
  const { log, projectDir, maxDiagnostics } = input;
  const trimmer = new BuildLogTrimmer({ projectDir, maxDiagnostics });
  let status: string | undefined;
  let clipped = false;
  let hasContent = false;
  for (const match of log.matchAll(/[^\r\n]+/g)) {
    const line = stripVTControlCharacters(match[0]);
    const trimmed = line.trim();
    if (!trimmed) continue;
    hasContent = true;
    if (/^\*\* (BUILD|TEST|ARCHIVE|ANALYZE|CLEAN) (SUCCEEDED|FAILED) \*\*$/.test(trimmed)) status = trimmed;
    if (line.length > 4096) clipped = true;
    trimmer.push(clipLine(line, 4096));
  }
  if (!hasContent) return errorText("Paste non-empty xcodebuild output in log.");
  const result = trimmer.finish();
  const note = clipped ? "\nLong lines were clipped at 4096 characters." : "";
  if (result.diagnostics.length === 0) {
    const summary = status ?? "Build status unknown.";
    return textResult(summary + " No recognized errors. Include the first failing command and its error lines if needed." + note);
  }
  const details = formatTrimmedLog(result, { offline: true });
  return textResult((status ? status + "\n" : "") + details + note);
}

/**
 * Turns raw device output (console streams, `.ips` crash reports) into a few lines an agent can
 * act on. Pure functions, tested against real captured fixtures.
 */

import { clipLine, clipText } from "../utils/text.ts";

/** A single console line longer than this is clipped. */
const MAX_LINE_CHARS = 300;
/** Total size of the console lines returned; older lines are dropped first. */
const MAX_CONSOLE_CHARS = 8_000;
const MAX_CRASH_SUMMARY_CHARS = 8_000;

/** Lines printed by devicectl itself or by the simulator runtime, not by the app. */
const CONSOLE_NOISE: readonly RegExp[] = [
  /^Launched application with .+ bundle identifier\.$/,
  /^Waiting for the application to terminate\.\.\.$/,
  /^objc\[\d+\]: Class .+ is implemented in both /,
];

/** `2026-12-22 00:40:29.037005+0300 MyApp[34630:10255873] ` before each Logger or NSLog message. */
const LOG_PREFIX = /^\d{4}-\d{2}-\d{2} (\d{2}:\d{2}:\d{2}\.\d{3})\d*(?:[+-]\d{4})? [^[]{1,64}\[\d+:\d+\] /;

export interface TrimmedLines {
  readonly lines: readonly string[];
  /** Lines dropped from the start to stay within the limit. */
  readonly omitted: number;
}

/**
 * Drops devicectl and runtime noise and blank lines, shortens log prefixes, clips long lines, then keeps the newest
 * lines that fit in both `maxLines` and the size budget.
 */
export function filterConsoleLines(lines: readonly string[], maxLines: number): TrimmedLines {
  // The console is a pseudo-terminal, so app lines arrive with a trailing carriage return.
  const useful = lines
    .map((line) => line.replace(/\r$/, "").replace(LOG_PREFIX, "$1 "))
    .filter((line) => line.trim() !== "" && !CONSOLE_NOISE.some((noise) => noise.test(line)))
    .map((line) => clipLine(line, MAX_LINE_CHARS));
  const newest = maxLines >= 1 ? useful.slice(-Math.floor(maxLines)) : [];
  const kept: string[] = [];
  let size = 0;
  for (let i = newest.length - 1; i >= 0; i -= 1) {
    const line = newest[i] ?? "";
    if (size + line.length + 1 > MAX_CONSOLE_CHARS) break;
    size += line.length + 1;
    kept.unshift(line);
  }
  return { lines: kept, omitted: useful.length - kept.length };
}

interface CrashFrame {
  readonly imageIndex?: number;
  readonly symbol?: string | null;
  readonly symbolLocation?: number;
  readonly imageOffset?: number;
}

interface CrashBody {
  readonly procName?: string;
  readonly exception?: { readonly type?: string; readonly signal?: string; readonly subtype?: string };
  readonly termination?: { readonly namespace?: string; readonly indicator?: string };
  readonly faultingThread?: number;
  readonly threads?: readonly { readonly queue?: string; readonly frames?: readonly CrashFrame[] }[];
  readonly usedImages?: readonly { readonly name?: string }[];
}

interface CrashHeader {
  readonly app_name?: string;
  readonly app_version?: string;
  readonly build_version?: string;
  readonly timestamp?: string;
  readonly bundleID?: string;
}

/**
 * Summarizes a JSON `.ips` crash report (header line + body document): app, exception,
 * termination reason and the crashed thread's top frames. Falls back to the last lines of the
 * raw text when the report is in an unknown format.
 */
export function summarizeCrashReport(text: string, maxFrames = 12): string {
  return clipText(summarize(text, maxFrames), MAX_CRASH_SUMMARY_CHARS);
}

function summarize(text: string, maxFrames: number): string {
  const newline = text.indexOf("\n");
  const header = parseJson<CrashHeader>(newline === -1 ? text : text.slice(0, newline));
  const body = newline === -1 ? null : parseJson<CrashBody>(text.slice(newline + 1));
  if (header === null || body === null) {
    const tail = text.trim().split("\n").slice(-40).map((line) => clipLine(line, MAX_LINE_CHARS));
    return `Crash report (unparsed, last lines):\n${tail.join("\n")}`;
  }

  const app = [header.app_name ?? body.procName ?? "app", header.app_version, header.build_version && `(${header.build_version})`]
    .filter(Boolean)
    .join(" ");
  const lines = [`Crash report: ${app}${header.timestamp ? ` at ${header.timestamp}` : ""}`];
  if (body.exception?.type) {
    lines.push(`Exception: ${body.exception.type}${body.exception.signal ? ` (${body.exception.signal})` : ""}`);
  }
  if (body.termination?.indicator) {
    lines.push(`Termination: ${[body.termination.namespace, body.termination.indicator].filter(Boolean).join(" ")}`);
  }
  lines.push(...crashedThread(body, maxFrames));
  return lines.join("\n");
}

function crashedThread(body: CrashBody, maxFrames: number): string[] {
  const index = body.faultingThread ?? 0;
  const thread = body.threads?.[index];
  if (thread?.frames === undefined) return [];
  const frames = thread.frames.slice(0, maxFrames).map((frame, i) => {
    const image = body.usedImages?.[frame.imageIndex ?? -1]?.name ?? "???";
    const symbol = frame.symbol ?? `0x${(frame.imageOffset ?? 0).toString(16)}`;
    const offset = frame.symbolLocation === undefined ? "" : ` + ${String(frame.symbolLocation)}`;
    // A space after the padding keeps a 26-character name such as libswift_Concurrency.dylib apart.
    return `  ${String(i).padEnd(3)}${image.padEnd(25)} ${symbol}${offset}`;
  });
  const more = thread.frames.length - frames.length;
  return [
    `Crashed thread ${String(index)}${thread.queue ? ` (${thread.queue})` : ""}:`,
    ...frames,
    ...(more > 0 ? [`  ... ${String(more)} more frames`] : []),
  ];
}

function parseJson<T>(text: string): T | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as T) : null;
  } catch {
    return null;
  }
}

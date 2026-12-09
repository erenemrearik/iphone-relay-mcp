import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { RelayError } from "../errors.ts";
import type { ImagePayload } from "../types.ts";
import { run, type ExecResult } from "./exec.ts";

const SIPS = "/usr/bin/sips";
const DEFAULT_MAX_WIDTH = 512;
const DEFAULT_QUALITY = 70;
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_WIDTH = 16;
const MAX_WIDTH = 4096;

export interface ShrinkOptions {
  /** Output is never wider than this; narrower images keep their size. */
  readonly maxWidth?: number;
  /** JPEG quality, 1 to 100. */
  readonly quality?: number;
  readonly timeoutMs?: number;
}

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Converts an image to a small JPEG with the macOS built-in `sips` and returns it base64-encoded,
 * ready for MCP image content. The input file is not modified.
 */
export async function shrinkToJpeg(inputPath: string, options: ShrinkOptions = {}): Promise<ImagePayload> {
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
  const quality = options.quality ?? DEFAULT_QUALITY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  validate(inputPath, maxWidth, quality);

  const original = await readImageSize(inputPath, timeoutMs);
  const target = targetSize(original, maxWidth);
  const workDir = await mkdtemp(join(tmpdir(), "iphone-relay-"));
  try {
    const outputPath = join(workDir, "shrunk.jpg");
    const resize = target.width < original.width ? ["--resampleWidth", String(target.width)] : [];
    const args = ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), ...resize, inputPath, "--out", outputPath];
    assertSuccess(await run(SIPS, args, { timeoutMs }), "convert the screenshot");

    const finalSize = await readImageSize(outputPath, timeoutMs);
    const jpeg = await readFile(outputPath);
    return {
      base64: jpeg.toString("base64"),
      mimeType: "image/jpeg",
      width: finalSize.width,
      height: finalSize.height,
      bytes: jpeg.length,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function readImageSize(path: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<ImageSize> {
  const result = await run(SIPS, ["-g", "pixelWidth", "-g", "pixelHeight", path], { timeoutMs });
  assertSuccess(result, "read the image size");
  return parseSipsSize(result.stdout);
}

/** Parses `sips -g pixelWidth -g pixelHeight` output. */
export function parseSipsSize(output: string): ImageSize {
  const width = /pixelWidth:\s*(\d+)/.exec(output)?.[1];
  const height = /pixelHeight:\s*(\d+)/.exec(output)?.[1];
  if (width === undefined || height === undefined) {
    throw new RelayError("image_failed", "Could not read the image size from sips output.");
  }
  return { width: Number(width), height: Number(height) };
}

/** Scales down to `maxWidth` keeping the aspect ratio; never scales up. */
export function targetSize(size: ImageSize, maxWidth: number): ImageSize {
  if (size.width <= maxWidth) return size;
  return { width: maxWidth, height: Math.max(1, Math.round((size.height * maxWidth) / size.width)) };
}

function validate(inputPath: string, maxWidth: number, quality: number): void {
  // An absolute path also guarantees the argument can never be read as a sips option.
  if (!isAbsolute(inputPath)) {
    throw new RelayError("invalid_input", `Image path must be absolute: ${inputPath}`);
  }
  if (!Number.isInteger(maxWidth) || maxWidth < MIN_WIDTH || maxWidth > MAX_WIDTH) {
    throw new RelayError("invalid_input", `maxWidth must be an integer from ${MIN_WIDTH} to ${MAX_WIDTH}.`);
  }
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
    throw new RelayError("invalid_input", "quality must be an integer from 1 to 100.");
  }
}

function assertSuccess(result: ExecResult, action: string): void {
  if (result.exitCode === 0 && !result.timedOut) return;
  const reason = result.timedOut ? "it timed out" : lastLine(result.stderr || result.stdout) || `exit code ${String(result.exitCode)}`;
  console.error(`[iphone-relay] sips failed to ${action}: ${result.stderr.trim()}`);
  throw new RelayError("image_failed", `Could not ${action} (${reason}).`);
}

function lastLine(text: string): string {
  return text.trim().split("\n").pop()?.trim() ?? "";
}

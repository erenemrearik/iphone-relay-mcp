import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { isRelayError } from "../errors.ts";
import { parseSipsSize, shrinkToJpeg, targetSize } from "./imageShrink.ts";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A solid grey RGB PNG, so the tests need no binary fixtures. */
function makePng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  const row = Buffer.alloc(1 + width * 3, 0x80);
  row[0] = 0; // filter: none
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("parseSipsSize", () => {
  test("reads pixel width and height from sips -g output", () => {
    const output = "/tmp/in.png\n  pixelWidth: 1179\n  pixelHeight: 2556\n";

    assert.deepEqual(parseSipsSize(output), { width: 1179, height: 2556 });
  });

  test("throws image_failed when a dimension is missing", () => {
    assert.throws(() => parseSipsSize("/tmp/in.png\n  pixelWidth: 10\n"), (e: unknown) =>
      isRelayError(e, "image_failed"),
    );
  });
});

describe("targetSize", () => {
  test("scales down to the max width and keeps the aspect ratio", () => {
    assert.deepEqual(targetSize({ width: 1179, height: 2556 }, 512), { width: 512, height: 1110 });
  });

  test("never upscales a narrow image", () => {
    assert.deepEqual(targetSize({ width: 300, height: 600 }, 512), { width: 300, height: 600 });
  });
});

describe("shrinkToJpeg", { skip: process.platform !== "darwin" && "sips is macOS only" }, () => {
  let dir = "";

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "iphone-relay-test-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("converts a wide PNG to a 512 px wide JPEG", async () => {
    const input = join(dir, "wide.png");
    await writeFile(input, makePng(1200, 600));

    const image = await shrinkToJpeg(input);

    assert.equal(image.mimeType, "image/jpeg");
    assert.equal(image.width, 512);
    assert.equal(image.height, 256);
    assert.ok(image.base64.startsWith("/9j/"), "base64 starts with the JPEG SOI marker");
    assert.equal(Buffer.from(image.base64, "base64").length, image.bytes);
  });

  test("keeps the size of an image already under the limit", async () => {
    const input = join(dir, "small.png");
    await writeFile(input, makePng(300, 150));

    const image = await shrinkToJpeg(input, { maxWidth: 512 });

    assert.equal(image.width, 300);
    assert.equal(image.height, 150);
  });

  test("rejects a relative path", async () => {
    await assert.rejects(shrinkToJpeg("relative.png"), (e: unknown) => isRelayError(e, "invalid_input"));
  });

  test("rejects out-of-range options", async () => {
    const input = join(dir, "opts.png");
    await assert.rejects(shrinkToJpeg(input, { quality: 0 }), (e: unknown) => isRelayError(e, "invalid_input"));
    await assert.rejects(shrinkToJpeg(input, { maxWidth: 5 }), (e: unknown) => isRelayError(e, "invalid_input"));
  });

  test("reports image_failed for a missing file", async () => {
    await assert.rejects(shrinkToJpeg(join(dir, "missing.png")), (e: unknown) => isRelayError(e, "image_failed"));
  });
});

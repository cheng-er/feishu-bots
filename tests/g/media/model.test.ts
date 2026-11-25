import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { FakeClock } from "../../fakes/fake-clock.ts";
import {
  MEDIA_FILE_MAX_BYTES,
  MEDIA_IMAGE_MAX_BYTES,
  fileExtension,
  imageBytesMatchName,
  inspectInboundImage,
  mediaLimit,
  mimeTypeForName,
  safeUploadName,
  sniffImageExtension,
  validateRelativePath,
} from "../../../server/media/model.ts";
import { readBoundedStream } from "../../../server/media/read.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const GIF = new Uint8Array(Buffer.from("GIF89a____", "latin1"));
const WEBP = new Uint8Array([...Buffer.from("RIFF____WEBP", "latin1"), 0]);
const TEXT = new Uint8Array(Buffer.from("not an image", "utf8"));

test("G1-02a image and file limits are 10 MB and 30 MB on both directions", () => {
  assert.equal(MEDIA_IMAGE_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(MEDIA_FILE_MAX_BYTES, 30 * 1024 * 1024);
  assert.equal(mediaLimit("image"), MEDIA_IMAGE_MAX_BYTES);
  assert.equal(mediaLimit("file"), MEDIA_FILE_MAX_BYTES);
});

test("G1-02b bounded stream accepts exactly the limit and rejects one more byte", async () => {
  const clock = new FakeClock();
  const exact = new Uint8Array(64).fill(7);
  const pass = await readBoundedStream(Readable.from([exact], { objectMode: false }), 64, 1000, clock);
  assert.deepEqual(pass, { kind: "ok", bytes: exact });

  const over = await readBoundedStream(Readable.from([exact, new Uint8Array([1])], { objectMode: false }), 64, 1000, clock);
  assert.deepEqual(over, { kind: "too_large" });

  const growing = Readable.from([exact.subarray(0, 63), new Uint8Array([1, 2])], { objectMode: false });
  assert.deepEqual(await readBoundedStream(growing, 64, 1000, clock), { kind: "too_large" });
});

test("G1-02b2 the platform ceilings accept 10 MB/30 MB and reject one byte more", async () => {
  const clock = new FakeClock();
  const imageExact = new Uint8Array(MEDIA_IMAGE_MAX_BYTES);
  assert.deepEqual(await readBoundedStream(Readable.from([imageExact], { objectMode: false }), MEDIA_IMAGE_MAX_BYTES, 1000, clock),
    { kind: "ok", bytes: imageExact });
  assert.deepEqual(await readBoundedStream(Readable.from([imageExact, new Uint8Array([1])], { objectMode: false }),
    MEDIA_IMAGE_MAX_BYTES, 1000, clock), { kind: "too_large" });
  const fileExact = new Uint8Array(MEDIA_FILE_MAX_BYTES);
  assert.deepEqual(await readBoundedStream(Readable.from([fileExact], { objectMode: false }), MEDIA_FILE_MAX_BYTES, 1000, clock),
    { kind: "ok", bytes: fileExact });
  assert.deepEqual(await readBoundedStream(Readable.from([fileExact, new Uint8Array([1])], { objectMode: false }),
    MEDIA_FILE_MAX_BYTES, 1000, clock), { kind: "too_large" });
});

test("G1-02c bounded stream distinguishes a timeout and a broken stream", async () => {
  const clock = new FakeClock();
  const hanging = new Readable({ read() {} });
  const pending = readBoundedStream(hanging, 64, 5000, clock);
  clock.advance(5000);
  assert.deepEqual(await pending, { kind: "timeout" });

  let sent = false;
  const broken = new Readable({
    read() {
      if (sent) return;
      sent = true;
      this.push(Buffer.from("partial"));
      process.nextTick(() => this.destroy(new Error("broken")));
    },
  });
  assert.deepEqual(await readBoundedStream(broken, 64, 1000, clock), { kind: "failed" });
  assert.equal(clock.pending, 0);
});

test("G1-02d image sniffing accepts known formats and rejects wrong content", () => {
  assert.equal(sniffImageExtension(PNG), "png");
  assert.equal(sniffImageExtension(JPEG), "jpg");
  assert.equal(sniffImageExtension(GIF), "gif");
  assert.equal(sniffImageExtension(WEBP), "webp");
  assert.equal(sniffImageExtension(TEXT), null);
  assert.deepEqual(inspectInboundImage(PNG), { extension: "png", mimeType: "image/png" });
  assert.equal(inspectInboundImage(TEXT), null);
  assert.deepEqual(imageBytesMatchName("photo.png", PNG), { ok: true, extension: "png", mimeType: "image/png" });
  assert.deepEqual(imageBytesMatchName("photo.png", TEXT), { ok: false });
  assert.deepEqual(imageBytesMatchName("photo.jpg", PNG), { ok: false });
});

test("G1-02e file names and MIME types are reduced to safe printable forms", () => {
  assert.equal(fileExtension("dir/REPORT.PDF"), "pdf");
  assert.equal(fileExtension("no-extension"), "");
  assert.equal(mimeTypeForName("report.pdf"), "application/pdf");
  assert.equal(mimeTypeForName("data.bin"), "application/octet-stream");
  assert.equal(safeUploadName("../evil name.txt", "txt"), "evil name.txt");
  assert.equal(safeUploadName("\u0000con.txt", "txt"), "con.txt");
  assert.equal(safeUploadName(null, "bin"), "attachment.bin");
});

test("G1-04a relative path validation rejects traversal, ADS, device names and aliases", () => {
  assert.deepEqual(validateRelativePath("notes/示例.png"), { ok: true, normalized: "notes/示例.png" });
  assert.deepEqual(validateRelativePath("notes\\sub\\file.txt"), { ok: true, normalized: "notes/sub/file.txt" });
  for (const invalid of [
    "../outside.txt", "a/../../b", "a//b", "./a", "a/.", "a/./b",
    "C:notes.png", "a/file.txt:stream", "a:stream", "\\\\server\\share\\file",
    "CON", "con.txt", "dir/NUL.txt", "COM1", "lpt9.log", "trailing. ", "a/b. ", "absolute/path\u0000",
  ]) {
    assert.deepEqual(validateRelativePath(invalid), { ok: false }, JSON.stringify(invalid));
  }
});

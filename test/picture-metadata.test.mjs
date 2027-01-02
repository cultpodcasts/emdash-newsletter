// What is taken out of a picture before it is attached to an email (cultpodcasts/freedomtimes#343).
// JPEG is covered in roundup.test.mjs, through the email.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanPicture } from "../packages/core/dist/picture-metadata.js";

const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part))));
const text = (cleaned) => Buffer.from(cleaned.bytes).toString("latin1");

test("a PNG loses its text, time and Exif chunks, and anything after its end", () => {
  const chunk = (type, data = "") => bytes([0, 0, 0, data.length], type, data, [0, 0, 0, 0]);
  const file = bytes([0x89], "PNG\r\n\x1a\n", chunk("IHDR", "size"), chunk("tEXt", "Author Ada"), chunk("eXIf", "GPS"), chunk("iCCP", "profile"), chunk("IDAT", "pixels"), chunk("IEND"), "trailer");
  const cleaned = cleanPicture(new Uint8Array(file));
  assert.equal(cleaned.mimeType, "image/png");
  assert.deepEqual(text(cleaned).match(/Ada|GPS|trailer|profile|pixels/g), ["profile", "pixels"]);
});

test("a WebP loses its Exif and XMP chunks, and the flags that say it has them", () => {
  const chunk = (type, data) => bytes(type, [data.length, 0, 0, 0], data, data.length % 2 ? [0] : []);
  const body = bytes("WEBP", chunk("VP8X", "\x2c\0\0\0\0\0\0\0\0\0"), chunk("VP8 ", "pixels"), chunk("EXIF", "GPS"), chunk("XMP ", "Ada"));
  const cleaned = cleanPicture(new Uint8Array(bytes("RIFF", [body.length, 0, 0, 0], body)));
  assert.equal(cleaned.mimeType, "image/webp");
  assert.doesNotMatch(text(cleaned), /GPS|Ada/);
  assert.equal(cleaned.bytes[20], 0x20, "only the colour profile flag is left");
  assert.equal(cleaned.bytes[4], cleaned.bytes.length - 8);
});

test("a GIF loses its comments and other applications' blocks, and keeps its repeating", () => {
  const blocks = (value) => bytes([value.length], value, [0]);
  const file = bytes(
    "GIF89a", [1, 0, 1, 0, 0, 0, 0],
    [0x21, 0xff, 11], "NETSCAPE2.0", blocks("\x01\0\0"),
    [0x21, 0xfe], blocks("by Ada"),
    [0x21, 0xff, 11], "XMP DataXMP", blocks("GPS"),
    [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2], blocks("pixels"),
    [0x3b], "trailer",
  );
  const cleaned = cleanPicture(new Uint8Array(file));
  assert.equal(cleaned.mimeType, "image/gif");
  assert.deepEqual(text(cleaned).match(/Ada|GPS|trailer|NETSCAPE|pixels/g), ["NETSCAPE", "pixels"]);
});

test("another kind of file, or one cut short, is refused", () => {
  for (const file of ["<svg xmlns='http://www.w3.org/2000/svg'/>", "\0\0\0 ftypavif\0\0\0\0\0\0\0\0", "\xff\xd8\xff\xe1\xff\xff short of its length"]) {
    assert.equal(cleanPicture(new Uint8Array(bytes(file))), null);
  }
});

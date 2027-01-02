/**
 * Removes what a picture file says about itself beyond the picture: where and when it was taken, with
 * what, by whom, comments, and anything after its end, such as a motion photo's video. Colour profiles,
 * and which way up a JPEG is, are kept.
 */

export interface CleanPicture {
  bytes: Uint8Array;
  mimeType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  extension: "jpg" | "png" | "gif" | "webp";
}

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

function join(parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** The orientation an Exif segment gives, 1 to 8, or 1. */
function orientationOf(segment: Uint8Array): number {
  const tiff = segment.subarray(10);
  const little = ascii(tiff, 0, 2) === "II";
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const short = (at: number) => (at + 2 <= tiff.length ? view.getUint16(at, little) : 0);
  const first = tiff.length >= 8 ? view.getUint32(4, little) : tiff.length;
  for (let i = 0; i < short(first); i++) {
    const entry = first + 2 + i * 12;
    if (short(entry) === 0x0112) {
      const value = short(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

/** An Exif segment that says which way up the picture is, and nothing else. */
const orientation = (value: number) =>
  new Uint8Array([
    0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8,
    0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0, 0, 0, 0, 0,
  ]);

function jpeg(bytes: Uint8Array): Uint8Array | null {
  const parts = [bytes.subarray(0, 2)];
  let at = 2;
  let scanned = false;
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(at, at + 2));
      at += 2;
      continue;
    }
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    const end = at + 2 + length;
    if (!(length >= 2) || end > bytes.length) return null;
    const segment = bytes.subarray(at, end);
    const names = (name: string) => ascii(segment, 4, name.length) === name;
    const about = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    // JFIF, the colour profile, and what Adobe's colours need to be read.
    const needed = (marker === 0xe0 && names("JFIF\0")) || (marker === 0xe2 && names("ICC_PROFILE\0")) || marker === 0xee;
    if (!about || needed) parts.push(segment);
    else if (marker === 0xe1 && names("Exif\0\0")) {
      const way = orientationOf(segment);
      if (way > 1) parts.push(orientation(way));
    }
    at = end;
    if (marker !== 0xda) continue;
    // The picture's data runs to the next marker.
    scanned = true;
    let next = at;
    while (next + 1 < bytes.length) {
      const follows = bytes[next + 1]!;
      if (bytes[next] === 0xff && follows !== 0 && follows !== 0xff && !(follows >= 0xd0 && follows <= 0xd7)) break;
      next++;
    }
    if (next + 1 >= bytes.length) next = bytes.length;
    parts.push(bytes.subarray(at, next));
    at = next;
  }
  return scanned ? join([...parts, new Uint8Array([0xff, 0xd9])]) : null;
}

function png(bytes: Uint8Array): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts = [bytes.subarray(0, 8)];
  for (let at = 8; at + 12 <= bytes.length; ) {
    const end = at + 12 + view.getUint32(at);
    if (end > bytes.length) return null;
    const type = ascii(bytes, at + 4, 4);
    if (!["tEXt", "zTXt", "iTXt", "tIME", "eXIf"].includes(type)) parts.push(bytes.subarray(at, end));
    if (type === "IEND") return join(parts);
    at = end;
  }
  return null;
}

function webp(bytes: Uint8Array): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = 8 + view.getUint32(4, true);
  if (end > bytes.length) return null;
  const parts: Uint8Array[] = [];
  for (let at = 12; at + 8 <= end; ) {
    const size = view.getUint32(at + 4, true);
    const next = at + 8 + size + (size % 2);
    if (at + 8 + size > end) return null;
    const type = ascii(bytes, at, 4);
    if (type !== "EXIF" && type !== "XMP ") {
      const chunk = bytes.slice(at, Math.min(next, end));
      // The flags that say there is Exif or XMP.
      if (type === "VP8X") chunk[8] = chunk[8]! & ~0x0c;
      parts.push(chunk);
    }
    at = next;
  }
  const body = join(parts);
  const head = bytes.slice(0, 12);
  new DataView(head.buffer).setUint32(4, 4 + body.length, true);
  return join([head, body]);
}

function gif(bytes: Uint8Array): Uint8Array | null {
  const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  /** Where a run of sub-blocks ends, after its empty one. */
  const after = (from: number) => {
    let at = from;
    while (at < bytes.length && bytes[at] !== 0) at += bytes[at]! + 1;
    return at + 1;
  };
  let at = 13 + table(bytes[10]!);
  const parts = [bytes.subarray(0, at)];
  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === 0x3b) return join([...parts, new Uint8Array([0x3b])]);
    let end: number;
    let keep = true;
    if (kind === 0x2c) end = after(at + 11 + table(bytes[at + 9]!));
    else if (kind === 0x21) {
      const label = bytes[at + 1];
      end = after(at + 2);
      // Of the applications' blocks, only the one that says how often an animation repeats.
      const application = ascii(bytes, at + 3, 11);
      keep = label === 0xf9 || label === 0x01 || (label === 0xff && (application === "NETSCAPE2.0" || application === "ANIMEXTS1.0"));
    } else return null;
    if (end > bytes.length) return null;
    if (keep) parts.push(bytes.subarray(at, end));
    at = end;
  }
  return null;
}

/** The picture without its metadata, or null if it is not a JPEG, PNG, GIF or WebP that can be read. */
export function cleanPicture(bytes: Uint8Array): CleanPicture | null {
  const made = (cleaned: Uint8Array | null, mimeType: CleanPicture["mimeType"], extension: CleanPicture["extension"]) =>
    cleaned ? { bytes: cleaned, mimeType, extension } : null;
  if (bytes.length < 16) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return made(jpeg(bytes), "image/jpeg", "jpg");
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return made(png(bytes), "image/png", "png");
  if (ascii(bytes, 0, 4) === "GIF8") return made(gif(bytes), "image/gif", "gif");
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return made(webp(bytes), "image/webp", "webp");
  return null;
}

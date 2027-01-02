/**
 * The pictures of a round-up, which are attached to each email, so that a sent email keeps them as
 * approved whatever becomes of the files (cultpodcasts/freedomtimes#343). They are read from the media
 * library when the email is made, without their metadata, and approval keeps a copy for the send in
 * the plugin's storage, deleted when the send can never run again.
 *
 * An email holds only so much. Where its pictures are more, smaller copies of them are attached, made
 * by the site's resizer. A post picture that still does not fit, or every one of them past the limit
 * on a site with no resizer, is linked at the website's address instead, and an embed's picture gives
 * way to a plain link.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { cleanPicture } from "./picture-metadata.js";
import type { EmailAttachment } from "./transport.js";

export const PICTURE_STORAGE = "pictures";
/** Of one file, and of all of an email's together: a host may limit a request to a service to 8 MB. */
export const MAX_PICTURE_BYTES = 2_000_000;
export const MAX_PICTURES_BYTES = 5_000_000;
/** The largest file read to make a smaller copy of. EmDash lets a plugin read no more by default. */
const MAX_ORIGINAL_BYTES = 10_000_000;
/** The smaller copies tried, in turn, until the pictures fit. The email's text column is 568 wide. */
const SIZES = [
  { width: 1136, quality: 80 },
  { width: 568, quality: 75 },
  { width: 568, quality: 55 },
];
/** Characters of base64 in one record: a database may limit the size of one row. */
const PIECE = 500_000;

/** A picture the text of a post shows, and what its block names it by. */
export interface PictureSource {
  src: string;
  ref: string;
  /** The picture of a video or social post, which the email can do without. */
  embed?: true;
}

/**
 * Makes a smaller copy of a picture: no wider than `width`, never enlarged, the right way up, and as a
 * JPEG, or a PNG from a PNG. The site gives one in its own code (`resizePicture`).
 */
export type PictureResizer = (
  picture: { bytes: Uint8Array; contentType: string },
  to: { width: number; quality: number },
) => Promise<Uint8Array>;

/** What is needed of a Cloudflare Images binding. */
export interface ImagesBinding {
  input(stream: ReadableStream<Uint8Array>): {
    transform(options: { width: number; fit: "scale-down" }): {
      output(options: { format: "image/jpeg" | "image/png"; quality?: number }): Promise<{ response(): Response }>;
    };
  };
}

/** A resizer that uses a Cloudflare Images binding, such as `env.IMAGES`. */
export const cloudflareImagesResizer =
  (images: ImagesBinding): PictureResizer =>
  async ({ bytes, contentType }, { width, quality }) => {
    const png = contentType === "image/png";
    const made = await images
      .input(new Blob([bytes.slice()]).stream() as ReadableStream<Uint8Array>)
      .transform({ width, fit: "scale-down" })
      .output(png ? { format: "image/png" } : { format: "image/jpeg", quality });
    return new Uint8Array(await made.response().arrayBuffer());
  };

/** A picture of an approved email. Its bytes are kept apart. */
export interface AttachedPicture {
  /** What the HTML names it by, as `cid:`. It is made from the bytes, so approval is bound to them. */
  contentId: string;
  filename: string;
  contentType: string;
  /** Of the file, in bytes. */
  size: number;
  /**
   * A smaller copy. It is named after the file it was made from and the size asked for, so that an
   * approval holds even if the resizer does not make the same bytes twice.
   */
  resized?: true;
}

export interface LoadedPicture extends AttachedPicture {
  /** Base64. */
  content: string;
}

/** The media library id of a picture, or "" if there is none to be had from what names it. */
export function mediaId({ src, ref }: PictureSource): string {
  const inPath = /\/_emdash\/api\/media\/asset\/([\w-]+)\//.exec(src)?.[1];
  // A file name, which some blocks have for a reference, is not an id.
  return inPath ?? (/^[\w-]+$/.test(ref) ? ref : "");
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Why a picture cannot be attached, as said to the admin. */
const UNREADABLE = {
  missing: "not in the media library (insert it again from there)",
  large: `over ${MAX_PICTURE_BYTES / 1_000_000} MB`,
  type: "not a JPEG, PNG, GIF or WebP that can be read",
};

/** A file of the library, without its metadata. */
interface Original {
  hash: string;
  bytes: Uint8Array;
  mimeType: string;
  extension: string;
}

const sha256Hex = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes.slice().buffer));

async function read(ctx: PluginContext, source: PictureSource, limit: number): Promise<Original | "missing" | "large" | "type"> {
  const id = mediaId(source);
  const item = id ? await ctx.media?.get(id) : null;
  if (!item || !ctx.media?.readBytes) return "missing";
  if ((item.size ?? 0) > limit) return "large";
  let found;
  try {
    found = await ctx.media.readBytes(id, { maxBytes: limit });
  } catch {
    return "missing";
  }
  const clean = cleanPicture(found.bytes);
  if (!clean) return "type";
  return { hash: await sha256Hex(clean.bytes), ...clean };
}

/** The picture as attached: the file, or with `size` a smaller copy of it. */
const attachment = ({ hash, bytes, mimeType, extension }: Original, size?: { width: number; quality: number }): LoadedPicture => ({
  contentId: `${hash.slice(0, 32)}${size ? `-${size.width}q${size.quality}` : ""}@newsletter`,
  filename: `picture-${hash.slice(0, 12)}.${extension}`,
  contentType: mimeType,
  size: bytes.length,
  content: base64(bytes),
  ...(size ? { resized: true as const } : {}),
});

/** A smaller copy, or the file itself where none smaller can be had. */
async function smaller(
  ctx: PluginContext,
  resize: PictureResizer,
  original: Original,
  size: { width: number; quality: number },
): Promise<LoadedPicture | null> {
  // A copy of a GIF may lose its movement.
  if (original.mimeType === "image/gif") return null;
  try {
    const made = cleanPicture(await resize({ bytes: original.bytes, contentType: original.mimeType }, size));
    if (made && made.bytes.length < original.bytes.length) return attachment({ ...made, hash: original.hash }, size);
  } catch (error) {
    ctx.log.warn("newsletter picture could not be resized", { error: error instanceof Error ? error.name : "unknown" });
  }
  return null;
}

const fits = (pictures: LoadedPicture[]) =>
  pictures.every(({ size }) => size <= MAX_PICTURE_BYTES) &&
  pictures.reduce((total, { size }) => total + size, 0) <= MAX_PICTURES_BYTES;

/**
 * The pictures of an email, by the address the website shows each at. `linked` are those of the post
 * that do not fit and are to be shown from the website. `problems` says why any of the post's cannot
 * be used at all. An embed's picture that cannot be attached is in neither.
 */
export async function readPictures(ctx: PluginContext, sources: PictureSource[], resize?: PictureResizer) {
  const byAddress = new Map<string, PictureSource>();
  for (const source of sources) {
    // One the post shows itself is not one the email can do without.
    if (!byAddress.get(source.src) || !source.embed) byAddress.set(source.src, source);
  }
  const refused = new Map<keyof typeof UNREADABLE, number>();
  const refuse = (why: keyof typeof UNREADABLE) => refused.set(why, (refused.get(why) ?? 0) + 1);

  // One for each file, the post's own pictures first, so that they are the last to be left out.
  const files = new Map<string, { original: Original; embed: boolean; addresses: string[] }>();
  for (const source of [...byAddress.values()].sort((a, b) => Number(!!a.embed) - Number(!!b.embed))) {
    const found = await read(ctx, source, resize ? MAX_ORIGINAL_BYTES : MAX_PICTURE_BYTES);
    if (typeof found === "string") {
      if (!source.embed) refuse(found);
      continue;
    }
    const held = files.get(found.hash);
    if (held) held.addresses.push(source.src);
    else files.set(found.hash, { original: found, embed: !!source.embed, addresses: [source.src] });
  }

  const wanted = [...files.values()];
  let chosen = wanted.map(({ original }) => attachment(original));
  if (resize) {
    for (const size of SIZES) {
      if (fits(chosen)) break;
      const next: LoadedPicture[] = [];
      // One after another: a host may limit what one request does at once.
      for (const [i, { original }] of wanted.entries()) next.push((await smaller(ctx, resize, original, size)) ?? chosen[i]!);
      chosen = next;
    }
  }

  const bySource = new Map<string, LoadedPicture>();
  const pictures: LoadedPicture[] = [];
  const linked = new Set<string>();
  let total = 0;
  for (const [i, { embed, addresses }] of wanted.entries()) {
    const picture = chosen[i]!;
    if (picture.size > MAX_PICTURE_BYTES) {
      if (!embed) refuse("large");
    } else if (total + picture.size > MAX_PICTURES_BYTES) {
      if (!embed) for (const address of addresses) linked.add(address);
    } else {
      total += picture.size;
      pictures.push(picture);
      for (const address of addresses) bySource.set(address, picture);
    }
  }
  const problems = [...refused].map(([why, count]) => `Pictures that cannot be attached, ${UNREADABLE[why]}: ${count}.`);
  return { bySource, pictures, linked, problems };
}

const pieces = ({ size }: AttachedPicture) => Math.ceil((4 * Math.ceil(size / 3)) / PIECE);
// With the size, as two resizes of one file need not give the same bytes.
const ids = (campaign: string, picture: AttachedPicture) =>
  Array.from({ length: pieces(picture) }, (_, i) => `${campaign}/${picture.contentId}/${picture.size}/${i}`);

/** Those of `pictures` whose kept bytes none of `held` uses. */
export const unusedBy = (pictures: AttachedPicture[], held: AttachedPicture[] = []) => {
  const used = new Set(held.map(({ contentId, size }) => `${contentId}/${size}`));
  return pictures.filter(({ contentId, size }) => !used.has(`${contentId}/${size}`));
};

type Records = StorageCollection<{ content: string }>;
const records = (ctx: PluginContext) => ctx.storage[PICTURE_STORAGE] as Records;

/** Keeps the bytes for a send. One already kept is the same picture, and is left. */
export async function keepPictures(ctx: PluginContext, campaign: string, pictures: LoadedPicture[]): Promise<void> {
  for (const picture of pictures) {
    for (const [i, id] of ids(campaign, picture).entries()) {
      await records(ctx).compareAndSet(id, null, { content: picture.content.slice(i * PIECE, (i + 1) * PIECE) });
    }
  }
}

/** The attachments of a send, or null if any of them is no longer all there. */
export async function keptAttachments(
  ctx: PluginContext,
  campaign: string,
  pictures: AttachedPicture[],
): Promise<EmailAttachment[] | null> {
  const attachments: EmailAttachment[] = [];
  for (const picture of pictures) {
    const wanted = ids(campaign, picture);
    const held = await records(ctx).getMany(wanted);
    if (wanted.some((id) => !held.has(id))) return null;
    const { contentId, filename, contentType } = picture;
    attachments.push({ contentId, filename, contentType, content: wanted.map((id) => held.get(id)!.content).join("") });
  }
  return attachments;
}

/** Deletes the copies of a send that can never run again. Never throws. */
export async function dropPictures(ctx: PluginContext, campaign: string, pictures: AttachedPicture[] = []): Promise<void> {
  try {
    const held = pictures.flatMap((picture) => ids(campaign, picture));
    if (held.length) await records(ctx).deleteMany(held);
  } catch (error) {
    ctx.log.error("newsletter pictures of a finished send could not be deleted", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

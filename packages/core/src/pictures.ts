/**
 * The pictures of a round-up, which are attached to each email, so that a sent email keeps them as
 * approved whatever becomes of the files (cultpodcasts/freedomtimes#343). They are read from the media
 * library when the email is made, without their metadata, and approval keeps a copy for the send in
 * the plugin's storage, deleted when the send can never run again.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { cleanPicture } from "./picture-metadata.js";
import type { EmailAttachment } from "./transport.js";

export const PICTURE_STORAGE = "pictures";
/** Of one file, and of all of an email's together: a host may limit a request to a service to 8 MB. */
export const MAX_PICTURE_BYTES = 2_000_000;
export const MAX_PICTURES_BYTES = 5_000_000;
/** Characters of base64 in one record: a database may limit the size of one row. */
const PIECE = 500_000;

/** A picture the text of a post shows, and what its block names it by. */
export interface PictureSource {
  src: string;
  ref: string;
}

/** A picture of an approved email. Its bytes are kept apart. */
export interface AttachedPicture {
  /** What the HTML names it by, as `cid:`. It is made from the bytes, so approval is bound to them. */
  contentId: string;
  filename: string;
  contentType: string;
  /** Of the file, in bytes. */
  size: number;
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
  total: `beyond ${MAX_PICTURES_BYTES / 1_000_000} MB for one email`,
};

async function load(ctx: PluginContext, source: PictureSource): Promise<LoadedPicture | keyof typeof UNREADABLE> {
  const id = mediaId(source);
  const item = id ? await ctx.media?.get(id) : null;
  if (!item || !ctx.media?.readBytes) return "missing";
  if ((item.size ?? 0) > MAX_PICTURE_BYTES) return "large";
  let read;
  try {
    read = await ctx.media.readBytes(id, { maxBytes: MAX_PICTURE_BYTES });
  } catch {
    return "missing";
  }
  const clean = cleanPicture(read.bytes);
  if (!clean) return "type";
  const hash = hex(await crypto.subtle.digest("SHA-256", clean.bytes.slice().buffer));
  return {
    contentId: `${hash.slice(0, 32)}@newsletter`,
    filename: `picture-${hash.slice(0, 12)}.${clean.extension}`,
    contentType: clean.mimeType,
    size: clean.bytes.length,
    content: base64(clean.bytes),
  };
}

/** The pictures of an email, by the address the website shows each at, and why any cannot be attached. */
export async function readPictures(ctx: PluginContext, sources: PictureSource[]) {
  const bySource = new Map<string, LoadedPicture>();
  const attached = new Map<string, LoadedPicture>();
  const refused = new Map<keyof typeof UNREADABLE, number>();
  let total = 0;
  for (const source of sources) {
    if (bySource.has(source.src)) continue;
    let found = await load(ctx, source);
    if (typeof found !== "string" && !attached.has(found.contentId)) {
      if (total + found.size > MAX_PICTURES_BYTES) found = "total";
      else {
        total += found.size;
        attached.set(found.contentId, found);
      }
    }
    if (typeof found === "string") refused.set(found, (refused.get(found) ?? 0) + 1);
    else bySource.set(source.src, found);
  }
  const problems = [...refused].map(([why, count]) => `Pictures that cannot be attached, ${UNREADABLE[why]}: ${count}.`);
  return { bySource, pictures: [...attached.values()], problems };
}

const pieces = ({ size }: AttachedPicture) => Math.ceil((4 * Math.ceil(size / 3)) / PIECE);
const ids = (campaign: string, picture: AttachedPicture) =>
  Array.from({ length: pieces(picture) }, (_, i) => `${campaign}/${picture.contentId}/${i}`);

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

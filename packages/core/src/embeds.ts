/**
 * The videos and social posts of a post, for the round-up email. Each shows as a picture that links to
 * the article, or, where there is no picture to copy, as a link naming what is there. A picture held
 * on another host is first copied into the website's media library, so that opening the email tells
 * that host nothing about who opened it. The copy is made when the email is previewed or approved, and
 * used again after that, though Bluesky is asked each time whether its picture may still be shown.
 * One that could not be had is not asked for again for an hour.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { sha256 } from "./crypto.js";
import { errorName } from "./signup.js";

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Where a picture can be copied from. Social posts on X and Mastodon have none to be had without an account. */
type Source = { kind: "youtube"; id: string } | { kind: "vimeo"; id: string } | { kind: "bluesky"; actor: string; post: string };

export interface Embed {
  /** What is there, such as "Video on YouTube: A title". */
  name: string;
  /** The block's own holding picture, as an image asset, if it has one. */
  poster: Node | null;
  source: Source | null;
}

/** The hosts asked for thumbnails, which the plugin has to be allowed to reach. */
export const THUMBNAIL_HOSTS = [
  "i.ytimg.com",
  "vimeo.com",
  "i.vimeocdn.com",
  "public.api.bsky.app",
  "cdn.bsky.app",
  "video.bsky.app",
];
export const THUMBNAIL_STORAGE = "thumbnails";
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 5_000;
/** Embeds of one post that get a copied picture; the rest are links, so that one request stays bounded. */
const MAX_COPIES = 20;
const RETRY_MS = 60 * 60_000;

const parsed = (value: string): URL | null => (/^https?:\/\//i.test(value) && URL.canParse(value) ? new URL(value) : null);
const host = (url: URL) => url.hostname.replace(/^(www|m)\./, "");

function youtubeId(value: string): string | null {
  const url = parsed(value);
  if (!url) return /^[\w-]{11}$/.test(value) ? value : null;
  const name = host(url);
  let id: string | null | undefined;
  if (name === "youtu.be") id = url.pathname.split("/")[1];
  else if (name === "youtube.com" || name === "youtube-nocookie.com") {
    id = url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:embed|shorts|live)\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function vimeoId(value: string): string | null {
  const url = parsed(value);
  if (!url) return /^\d+$/.test(value) ? value : null;
  if (host(url) !== "vimeo.com" && host(url) !== "player.vimeo.com") return null;
  return /^\/(?:video\/)?(\d+)(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
}

function blueskyPost(value: string): Source | null {
  const url = parsed(value);
  if (!url || host(url) !== "bsky.app") return null;
  const found = /^\/profile\/([\w.:-]+)\/post\/(\w+)\/?$/.exec(url.pathname);
  return found ? { kind: "bluesky", actor: found[1]!, post: found[2]! } : null;
}

/** An address of a provider's page, as the generic "embed" block holds it, by whose it is. */
function kindOf(address: string): string {
  const url = parsed(address);
  if (!url) return "";
  const name = host(url);
  if (youtubeId(address)) return "youtube";
  if (vimeoId(address)) return "vimeo";
  if ((name === "x.com" || name === "twitter.com") && /\/status\/\d+/.test(url.pathname)) return "tweet";
  if (blueskyPost(address)) return "bluesky";
  return "";
}

/** A holding picture, which a block gives as an address or as a media library object. */
function posterOf(value: unknown): Node | null {
  if (typeof value === "string") return value.trim() ? { url: value.trim() } : null;
  if (!isNode(value)) return null;
  const asset = isNode(value["asset"]) ? value["asset"] : value;
  const key = text(asset["storageKey"]) || text(asset["id"]);
  return { ...asset, ...(/^[\w-]+\.[a-z0-9]{2,5}$/i.test(key) ? { meta: { storageKey: key } } : {}) };
}

const NAMES: Record<string, string> = {
  youtube: "Video on YouTube",
  vimeo: "Video on Vimeo",
  video: "Video",
  tweet: "Post on X",
  bluesky: "Post on Bluesky",
  mastodon: "Post on Mastodon",
};

/** The video or social post a block shows, or null for any other block. */
export function embedOf(block: Node): Embed | null {
  const type = text(block["_type"]);
  const asset = isNode(block["asset"]) ? block["asset"] : {};
  const address = text(block["url"]) || text(block["id"]) || text(asset["url"]);
  let kind = Object.hasOwn(NAMES, type) ? type : "";
  if (type === "embed" || type === "video") {
    const provider = text(block["provider"]).toLowerCase();
    if (provider === "audio") return null;
    kind = kindOf(address) || (provider === "video" || type === "video" ? "video" : provider === "mastodon" ? "mastodon" : "");
  }
  // An empty block shows nothing on the website either.
  if (!kind || !(address || text(asset["_ref"]))) return null;
  const title = text(block["title"]) || text(block["caption"]);
  let source: Source | null = null;
  if (kind === "youtube") {
    const id = youtubeId(address);
    if (id) source = { kind, id };
  } else if (kind === "vimeo") {
    const id = vimeoId(address);
    if (id) source = { kind, id };
  } else if (kind === "bluesky") source = blueskyPost(address);
  return { name: title ? `${NAMES[kind]}: ${title}` : NAMES[kind]!, poster: posterOf(block["poster"]), source };
}

/** A copy kept on the website. */
export interface Thumbnail {
  mediaId: string;
  /** A path of the website. */
  url: string;
  width?: number;
}

export const thumbnailKey = (source: Source) =>
  source.kind === "bluesky" ? `bluesky:${source.actor}/${source.post}` : `${source.kind}:${source.id}`;

async function fetched(ctx: PluginContext, url: string): Promise<Response> {
  const response = await ctx.http!.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw Object.assign(new Error("not answered"), { name: `Status${response.status}` });
  return response;
}

/** The picture of a Bluesky post, or "" where it has none or its author shows it to signed-in people only. */
async function blueskyPicture(ctx: PluginContext, { actor, post }: { actor: string; post: string }): Promise<string> {
  const uri = encodeURIComponent(`at://${actor}/app.bsky.feed.post/${post}`);
  const answer = await fetched(ctx, `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${uri}&depth=0&parentHeight=0`);
  const body = (await answer.json()) as { thread?: { post?: Node } };
  const found = body.thread?.post;
  if (!found) return "";
  const author = isNode(found["author"]) ? found["author"] : {};
  const labels = [found["labels"], author["labels"]].flatMap((list) => (Array.isArray(list) ? list.filter(isNode) : []));
  // "!no-unauthenticated", and the labels that a picture is hidden behind a warning for.
  if (labels.some((label) => ["!no-unauthenticated", "!hide", "!warn", "porn", "sexual", "nudity", "graphic-media"].includes(text(label["val"])))) {
    return "";
  }
  let embed = isNode(found["embed"]) ? found["embed"] : {};
  if (isNode(embed["media"])) embed = embed["media"];
  const images = Array.isArray(embed["images"]) ? embed["images"].filter(isNode) : [];
  const external = isNode(embed["external"]) ? embed["external"] : {};
  return text(images[0]?.["thumb"]) || text(embed["thumbnail"]) || text(external["thumb"]);
}

async function pictureAddress(ctx: PluginContext, source: Source): Promise<string> {
  if (source.kind === "youtube") return `https://i.ytimg.com/vi/${source.id}/hqdefault.jpg`;
  if (source.kind === "bluesky") return blueskyPicture(ctx, source);
  const page = encodeURIComponent(`https://vimeo.com/${source.id}`);
  const answer = await fetched(ctx, `https://vimeo.com/api/oembed.json?width=640&url=${page}`);
  return text(((await answer.json()) as Node)["thumbnail_url"]);
}

/** The type the bytes show they are, or "". */
function pictureType(bytes: Uint8Array): [mimeType: string, extension: string] | null {
  const starts = (at: number, ...values: number[]) => values.every((value, i) => bytes[at + i] === value);
  if (starts(0, 0xff, 0xd8, 0xff)) return ["image/jpeg", "jpg"];
  if (starts(0, 0x89, 0x50, 0x4e, 0x47)) return ["image/png", "png"];
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return ["image/webp", "webp"];
  return null;
}

/** What is remembered of one source: its copy, if any, and when it last could not be had. */
type Held = Partial<Thumbnail> & { failedAt?: number };

const recordsOf = (ctx: PluginContext) => ctx.storage[THUMBNAIL_STORAGE] as StorageCollection<Held>;

/** The copy, if the library still has it. */
async function stillHeld(ctx: PluginContext, held: Held | undefined): Promise<Thumbnail | null> {
  return held?.mediaId && (await ctx.media?.get(held.mediaId)) ? (held as Thumbnail) : null;
}

/** The website's copy of one source's picture, made now if there is none. Null if there is no picture. */
async function copy(ctx: PluginContext, source: Source, now: number): Promise<Thumbnail | null> {
  const records = recordsOf(ctx);
  const id = await sha256(thumbnailKey(source));
  const held = await records.getVersioned(id);
  if (held?.value.failedAt !== undefined && now - held.value.failedAt < RETRY_MS) return null;
  /** No picture for now. A copy already made is kept for when there is again. */
  const failed = async (kept: Held = held?.value ?? {}) => {
    await records.compareAndSet(id, held?.revision ?? null, { ...kept, failedAt: now });
    return null;
  };
  const existing = await stillHeld(ctx, held?.value);
  // A Bluesky post may since have been deleted, or hidden from signed-out readers.
  if (existing && source.kind !== "bluesky") return existing;
  if (!ctx.http || !ctx.media?.upload) return null;
  try {
    const address = await pictureAddress(ctx, source);
    if (!address.startsWith("https://")) {
      // The provider says there is none to show, so a copy made earlier goes too.
      if (existing) await ctx.media.delete?.(existing.mediaId);
      return await failed({});
    }
    if (existing) return existing;
    const answer = await fetched(ctx, address);
    // Before it is read, where the host says how large it is.
    if (Number(answer.headers.get("content-length")) > MAX_BYTES) return await failed();
    const bytes = new Uint8Array(await answer.arrayBuffer());
    const type = pictureType(bytes);
    if (!type || bytes.length > MAX_BYTES) return await failed();
    const uploaded = await ctx.media.upload(`newsletter-thumbnail-${id.slice(0, 16)}.${type[1]}`, type[0], bytes.slice().buffer);
    const width = (await ctx.media.get(uploaded.mediaId))?.width;
    const thumbnail: Thumbnail = { mediaId: uploaded.mediaId, url: uploaded.url, ...(width ? { width } : {}) };
    if ((await records.compareAndSet(id, held?.revision ?? null, thumbnail)).applied) return thumbnail;
    // Copied by another request meanwhile, whose copy every preview is to show.
    await ctx.media.delete?.(uploaded.mediaId);
    return await stillHeld(ctx, (await records.getVersioned(id))?.value);
  } catch (error) {
    // Bluesky answers 400 for a post that is not there.
    if (source.kind === "bluesky" && existing && error instanceof Error && error.name === "Status400") {
      await ctx.media.delete?.(existing.mediaId);
      return await failed({});
    }
    await failed();
    throw error;
  }
}

/**
 * The website's copies of the pictures of a post's videos and social posts, by {@link thumbnailKey}.
 * One that cannot be copied is left out, and shows as a link. Never throws.
 */
export async function copyThumbnails(ctx: PluginContext, content: unknown, hasPoster: (embed: Embed) => boolean, now: number) {
  const found = new Map<string, Thumbnail>();
  const tried = new Set<string>();
  for (const block of Array.isArray(content) ? content.filter(isNode) : []) {
    const embed = embedOf(block);
    if (!embed?.source || hasPoster(embed)) continue;
    const key = thumbnailKey(embed.source);
    if (tried.has(key)) continue;
    // The same ones at every preview, or approval would be refused.
    if (tried.size === MAX_COPIES) break;
    tried.add(key);
    try {
      const thumbnail = await copy(ctx, embed.source, now);
      if (thumbnail) found.set(key, thumbnail);
    } catch (error) {
      ctx.log.warn("newsletter thumbnail could not be copied", { error: errorName(error) });
    }
  }
  return found;
}

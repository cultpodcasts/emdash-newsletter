/**
 * Portable Text (EmDash's rich text) as email HTML and as plain text. Text and pictures are carried
 * over, and a video or social post shows as a picture or a link to the article (embeds.ts); other
 * blocks are left on the website. Only the website's own files are shown. For an email they are
 * attached to it (pictures.ts): without `attached`, a picture is linked at the website's address.
 */
import { embedOf, thumbnailKey, type Embed, type Thumbnail } from "./embeds.js";
import { escapeHtml } from "./messages.js";
import { mediaId, type PictureSource } from "./pictures.js";

export interface RenderedContent {
  html: string;
  text: string;
  /** False if no words of the post were carried over, only notes and dividers. */
  hasText: boolean;
  /** The kinds of block left out, each once. */
  omitted: string[];
  /** How many pictures the email shows, and how many of them have no alt text. */
  images: { count: number; withoutAlt: number };
  /** The videos and social posts: how many show a picture, and how many only a link. */
  embeds: { pictured: number; linked: number };
  /** The website's files the pictures shown are from. */
  pictures: PictureSource[];
}

export interface RenderOptions {
  /** Makes a site path absolute. */
  url: (path: string) => string;
  /** The article on the website, or "". */
  articleUrl: string;
  /** The website's copies of embeds' pictures, by {@link thumbnailKey}. */
  thumbnails?: ReadonlyMap<string, Thumbnail>;
  /**
   * The content ids of the attached pictures, by address, or null for one to be linked at that address.
   * A picture that is not in it is not shown.
   */
  attached?: ReadonlyMap<string, string | null>;
}
/** What the HTML names a picture by, or "" if it is not to be shown. */
const shownAt = (src: string, { attached }: RenderOptions) => {
  if (!attached) return src;
  const contentId = attached.get(src);
  if (contentId === null) return src;
  return contentId ? `cid:${contentId}` : "";
};

/** The width of the email's text column, which no picture is wider than. */
const IMAGE_WIDTH = 568;
const MEDIA_PATH = "/_emdash/api/media/file/";
/** The names of the picture files mail programs may show. Not SVG, which many do not. */
const PICTURE_FILE = /[^/]\.(jpe?g|jfif|png|gif|webp|avif)$/i;
const OMITTED_NOTE = "Part of this article is only on the website.";
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const MARK_TAGS: Record<string, string> = { strong: "strong", em: "em", underline: "u", "strike-through": "s", code: "code" };

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Only addresses a reader's mail program can safely open. */
function linkTarget(href: unknown, { url }: RenderOptions): string {
  const value = text(href).trim();
  if (/^(https?:\/\/|mailto:)/i.test(value)) return value;
  return /^\/(?!\/)/.test(value) ? url(value) : "";
}

/**
 * The public address of an image's file, or "" if an email should not link it: it must be a picture
 * file of this website, over https, and never a page or other path of it. An address with a query is
 * refused and a fragment dropped, so nothing about a send or a reader can be in it.
 */
function imageSource(asset: Node, { url }: RenderOptions): string {
  const meta = isNode(asset["meta"]) ? asset["meta"] : {};
  const ref = text(asset["_ref"]).trim();
  // A bare media id is not a file name, and the website's file route does not find one.
  const key = text(meta["storageKey"]).trim() || (/^[\w-]+\.[a-z0-9]{2,5}$/i.test(ref) ? ref : "");
  // The stored address first, as the website does.
  const stored = text(asset["url"]).trim() || text(asset["src"]).trim() || (key ? MEDIA_PATH + encodeURIComponent(key) : "");
  if (!/^(https:\/\/|\/)/i.test(stored)) return "";
  try {
    const site = new URL(url("/"));
    const file = new URL(stored, site);
    if (file.protocol !== "https:" || file.origin !== site.origin || file.username || file.password) return "";
    // Decoded, so that an encoded name is judged by what it names.
    if (file.search || !PICTURE_FILE.test(decodeURIComponent(file.pathname))) return "";
    // Both also drop a bare "?" or "#".
    file.search = "";
    file.hash = "";
    return file.href;
  } catch {
    return "";
  }
}

/** An image block as email HTML and plain text, or null if it cannot be shown. */
function image(block: Node, options: RenderOptions) {
  const asset = isNode(block["asset"]) ? block["asset"] : {};
  const source = imageSource(asset, options);
  const src = source && shownAt(source, options);
  if (!src) return null;
  // As the website does, the block's alt text, or else the file's.
  const alt = text(block["alt"]).trim() || text(asset["alt"]).trim();
  const caption = text(block["caption"]).trim();
  const link = isNode(block["link"]) ? block["link"]["href"] : block["link"];
  const href = linkTarget(link, options);
  // Some mail programs ignore max-width and go by the width attribute. Without a stored width there is
  // none, as one could stretch a small picture.
  const own = [block["displayWidth"], block["width"], asset["width"]].map(Number).find((width) => width >= 1);
  const width = own === undefined ? "" : ` width="${Math.round(Math.min(own, IMAGE_WIDTH))}"`;
  const img =
    `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${width} ` +
    `style="display:block;max-width:100%;height:auto;border:0">`;
  // A caption that only repeats the alt text is not said twice in the plain text.
  const label = alt && alt !== caption ? `[Image: ${alt}]` : "[Image]";
  return {
    html:
      `<div class="image">${href ? `<a href="${escapeHtml(href)}">${img}</a>` : img}` +
      (caption ? `<p class="caption">${escapeHtml(caption)}</p>` : "") +
      "</div>",
    text: [href ? `${label} (${href})` : label, caption].filter(Boolean).join("\n"),
    alt,
    source: { src: source, ref: text(asset["_ref"]) },
  };
}

/** An embed's own holding picture, if it is one the email can carry. */
function ownPicture(embed: Embed, options: RenderOptions): PictureSource | null {
  if (!embed.poster) return null;
  const src = imageSource(embed.poster, options);
  const source = { src, ref: text(embed.poster["_ref"]) || text(embed.poster["id"]) };
  return src && mediaId(source) ? source : null;
}

/** Whether an embed has a picture of its own, so that none need be copied. */
export const hasPoster = (embed: Embed, options: Pick<RenderOptions, "url">) => !!ownPicture(embed, options as RenderOptions);

/** A video or social post as email HTML and plain text: its picture and its name, both to the article. */
function embedded(embed: Embed, options: RenderOptions) {
  const own = ownPicture(embed, options);
  const copied = own || !embed.source ? undefined : options.thumbnails?.get(thumbnailKey(embed.source));
  const copiedSrc = copied ? imageSource({ url: copied.url }, options) : "";
  const source = own ?? (copiedSrc ? { src: copiedSrc, ref: copied!.mediaId } : null);
  const src = source ? shownAt(source.src, options) : "";
  const stored = Number(own ? embed.poster!["width"] : copied?.width);
  const { articleUrl } = options;
  const linked = (html: string) => (articleUrl ? `<a href="${escapeHtml(articleUrl)}">${html}</a>` : html);
  const width = stored >= 1 ? ` width="${Math.round(Math.min(stored, IMAGE_WIDTH))}"` : "";
  const img = src
    ? linked(`<img src="${escapeHtml(src)}" alt="${escapeHtml(embed.name)}"${width} style="display:block;max-width:100%;height:auto;border:0">`)
    : "";
  return {
    source: src ? source : null,
    html: `<div class="image">${img}<p class="caption">${linked(escapeHtml(embed.name))}</p></div>`,
    text: articleUrl ? `[${embed.name}] (${articleUrl})` : `[${embed.name}]`,
  };
}

function inline(block: Node, options: RenderOptions): { html: string; text: string } {
  const links = new Map<string, string>();
  for (const def of nodes(block["markDefs"])) {
    const href = def["_type"] === "link" ? linkTarget(def["href"], options) : "";
    if (href) links.set(text(def["_key"]), href);
  }
  const runs: Array<{ href: string; html: string; text: string }> = [];
  for (const span of nodes(block["children"])) {
    const value = text(span["text"]);
    const marks = Array.isArray(span["marks"]) ? span["marks"].map(text) : [];
    let html = escapeHtml(value).replaceAll("\n", "<br>");
    for (const mark of marks) {
      const tag = Object.hasOwn(MARK_TAGS, mark) ? MARK_TAGS[mark] : undefined;
      if (tag) html = `<${tag}>${html}</${tag}>`;
    }
    const href = marks.map((mark) => links.get(mark)).find(Boolean) ?? "";
    // One link for neighbouring spans of the same link, whatever else marks them.
    const last = runs.at(-1);
    if (last && last.href === href) {
      last.html += html;
      last.text += value;
    } else runs.push({ href, html, text: value });
  }
  return {
    html: runs.map((run) => (run.href ? `<a href="${escapeHtml(run.href)}">${run.html}</a>` : run.html)).join(""),
    text: runs
      .map((run) => (run.href && run.href !== run.text ? `${run.text} (${run.href})` : run.text))
      .join(""),
  };
}

export function renderPortableText(content: unknown, options: RenderOptions): RenderedContent {
  const html: string[] = [];
  const plain: string[] = [];
  const omitted = new Set<string>();
  /** Open lists, outermost first, with the number of the last item in each. */
  const lists: Array<{ tag: "ul" | "ol"; count: number }> = [];
  let listLines: string[] = [];
  let noted = false;
  let hasText = false;
  const images = { count: 0, withoutAlt: 0 };
  const embeds = { pictured: 0, linked: 0 };
  const pictures: PictureSource[] = [];
  const carried = (value: string) => {
    if (value.trim()) hasText = true;
  };

  const closeLists = (depth: number) => {
    while (lists.length > depth) html.push(`</li></${lists.pop()!.tag}>`);
    if (depth === 0 && listLines.length) {
      plain.push(listLines.join("\n"));
      listLines = [];
    }
  };

  const leaveOut = (type: string) => {
    omitted.add(type);
    // One note for blocks left out in a row.
    if (noted) return;
    const { articleUrl } = options;
    html.push(
      articleUrl
        ? `<p><em><a href="${escapeHtml(articleUrl)}">${OMITTED_NOTE}</a></em></p>`
        : `<p><em>${OMITTED_NOTE}</em></p>`,
    );
    plain.push(articleUrl ? `[${OMITTED_NOTE} ${articleUrl}]` : `[${OMITTED_NOTE}]`);
    noted = true;
  };
  /** False if it cannot be shown. */
  const picture = (block: Node) => {
    const shown = image(block, options);
    if (!shown) return false;
    html.push(shown.html);
    plain.push(shown.text);
    images.count++;
    pictures.push(shown.source);
    if (!shown.alt) images.withoutAlt++;
    noted = false;
    return true;
  };

  for (const block of nodes(content)) {
    const type = text(block["_type"]);
    if (type === "block" && block["listItem"]) {
      const tag = block["listItem"] === "number" ? "ol" : "ul";
      // A list can only go one level deeper at a time.
      const level = Math.min(Math.max(Number(block["level"]) || 1, 1), lists.length + 1);
      closeLists(level);
      if (lists.length === level && lists[level - 1]!.tag !== tag) closeLists(level - 1);
      if (lists.length === level) html.push("</li>");
      else {
        lists.push({ tag, count: 0 });
        html.push(`<${tag}>`);
      }
      const list = lists[level - 1]!;
      list.count++;
      const line = inline(block, options);
      carried(line.text);
      html.push(`<li>${line.html}`);
      listLines.push(`${"  ".repeat(level - 1)}${tag === "ol" ? `${list.count}.` : "-"} ${line.text}`);
      noted = false;
      continue;
    }
    closeLists(0);
    if (type === "block") {
      const line = inline(block, options);
      if (!line.text.trim()) continue;
      carried(line.text);
      const style = text(block["style"]);
      const tag = style === "blockquote" ? "blockquote" : HEADINGS.has(style) ? style : "p";
      html.push(`<${tag}>${line.html}</${tag}>`);
      plain.push(tag === "blockquote" ? line.text.replace(/^/gm, "> ") : line.text);
    } else if (type === "code") {
      const code = text(block["code"]);
      carried(code);
      html.push(`<pre>${escapeHtml(code)}</pre>`);
      plain.push(code);
    } else if (type === "break" || type === "divider") {
      html.push("<hr>");
      plain.push("---");
    } else if (type === "image") {
      if (!picture(block)) leaveOut(type);
      continue;
    } else if (type === "gallery") {
      const all = nodes(block["images"]);
      let shown = 0;
      for (const item of all) if (picture(item)) shown++;
      if (!all.length || shown < all.length) leaveOut(type);
      continue;
    } else {
      const embed = embedOf(block);
      if (!embed) {
        leaveOut(type || "unknown");
        continue;
      }
      const shown = embedded(embed, options);
      html.push(shown.html);
      plain.push(shown.text);
      if (shown.source) {
        embeds.pictured++;
        images.count++;
        pictures.push({ ...shown.source, embed: true });
      } else embeds.linked++;
    }
    noted = false;
  }
  closeLists(0);
  return { html: html.join(""), text: plain.join("\n\n"), hasText, omitted: [...omitted], images, embeds, pictures };
}

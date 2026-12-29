/**
 * Portable Text (EmDash's rich text) as email HTML and as plain text. Only text is carried over:
 * images, embeds and other blocks are left on the website, partly because a picture loaded from the
 * site would show who opened the email.
 */
import { escapeHtml } from "./messages.js";

export interface RenderedContent {
  html: string;
  text: string;
  /** False if no words of the post were carried over, only notes and dividers. */
  hasText: boolean;
  /** The kinds of block left out, each once. */
  omitted: string[];
}

export interface RenderOptions {
  /** Makes a site path absolute. */
  url: (path: string) => string;
  /** The article on the website, or "". */
  articleUrl: string;
}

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
    } else {
      omitted.add(type || "unknown");
      // One note for blocks left out in a row.
      if (noted) continue;
      const { articleUrl } = options;
      html.push(
        articleUrl
          ? `<p><em><a href="${escapeHtml(articleUrl)}">${OMITTED_NOTE}</a></em></p>`
          : `<p><em>${OMITTED_NOTE}</em></p>`,
      );
      plain.push(articleUrl ? `[${OMITTED_NOTE} ${articleUrl}]` : `[${OMITTED_NOTE}]`);
      noted = true;
      continue;
    }
    noted = false;
  }
  closeLists(0);
  return { html: html.join(""), text: plain.join("\n\n"), hasText, omitted: [...omitted] };
}

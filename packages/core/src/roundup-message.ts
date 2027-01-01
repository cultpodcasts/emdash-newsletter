/** The newsletter email made from one post, as HTML with a plain-text version. */
import { escapeHtml, type MessageBody, type UnsubscribeChoice } from "./messages.js";
import type { RenderedContent } from "./portable-text.js";
import { senderLine, type Sender } from "./sender.js";

export interface RoundupContext {
  site: string;
  newsletter: string;
  title: string;
  /** The article on the website, or "". */
  articleUrl: string;
  privacyUrl: string;
  sender: Sender;
  /** How to stop it: in both versions of the email. */
  unsubscribe: UnsubscribeChoice[];
}

// Fluid up to 600px. Colours are set for both schemes, so that a mail program in dark mode does not
// have to guess; the ones that ignore <style> show plain dark-on-light text.
const STYLE = [
  "body{margin:0;padding:0;background:#ffffff;color:#1a1a1a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:17px;line-height:1.6}",
  ".wrap{max-width:600px;margin:0 auto;padding:24px 16px;overflow-wrap:break-word;word-break:break-word}",
  "h1{font-size:26px;line-height:1.3}h2{font-size:21px;line-height:1.35}h3,h4,h5,h6{font-size:18px}",
  "a{color:#0b57a4}blockquote{margin:16px 0;padding-left:14px;border-left:3px solid #cccccc}",
  ".image{margin:16px 0}.caption{margin:6px 0 0;font-size:14px;color:#555555}",
  "pre{white-space:pre-wrap;font-size:14px}.foot{margin-top:32px;border-top:1px solid #dddddd;font-size:14px;color:#555555}",
  "@media (prefers-color-scheme:dark){body{background:#121212!important;color:#e8e8e8!important}a{color:#8ab4f8!important}",
  "blockquote{border-color:#555555!important}.caption{color:#b0b0b0!important}.foot{color:#b0b0b0!important;border-color:#333333!important}}",
].join("");

const link = (url: string, label: string) => `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
const paragraph = (html: string) => `<p>${html}</p>`;

export function roundupMessage(context: RoundupContext, content: Pick<RenderedContent, "html" | "text">): MessageBody {
  const { site, newsletter, title, articleUrl, privacyUrl, sender, unsubscribe } = context;
  const why = `You are receiving this because you subscribed to ${newsletter} from ${site}.`;

  const foot = [
    paragraph(escapeHtml(why)),
    ...unsubscribe.map(({ label, url }) => paragraph(link(url, `Unsubscribe from ${label}`))),
    ...(privacyUrl ? [paragraph(link(privacyUrl, "Privacy notice"))] : []),
    paragraph(escapeHtml(senderLine(sender))),
  ];
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">` +
    `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><div class="wrap">` +
    `<h1>${escapeHtml(title)}</h1>${content.html}` +
    (articleUrl ? paragraph(link(articleUrl, "Read this on the website")) : "") +
    `<div class="foot">${foot.join("")}</div></div></body></html>`;

  const text = [
    title,
    content.text,
    ...(articleUrl ? [`Read this on the website: ${articleUrl}`] : []),
    "-- ",
    why,
    ...unsubscribe.map(({ label, url }) => `Unsubscribe from ${label}: ${url}`),
    ...(privacyUrl ? [`Privacy notice: ${privacyUrl}`] : []),
    senderLine(sender),
  ].join("\n\n");

  return { subject: title, text, html };
}

import { getPublicPluginApiRouteHandler, type PublicPluginRuntimeLocals } from "emdash/plugin-utils";
import { LINK_PATTERN } from "./contact-list.js";
import { TOKEN_PATTERN } from "./crypto.js";
import { escapeHtml } from "./messages.js";
import { PLUGIN_ID } from "./plugin.js";
import { errorName } from "./signup.js";

const MESSAGES: Record<string, [title: string, text: string]> = {
  "check-email": ["Check your email", "If there is a signup to confirm, we have emailed you a link. If none arrives, you may have been emailed recently, or we may be unable to email this address."],
  confirmed: ["Subscription confirmed", "You are subscribed."],
  "already-confirmed": ["Already confirmed", "You have already confirmed this subscription. There is nothing more to do."],
  "invalid-link": ["Link not valid", "This link has expired or is no longer valid. If you have already pressed Confirm, you were subscribed then. Otherwise sign up again."],
  "resubscribe-at-service": ["Not subscribed", "Our mailing list service will not add this address again from this website. Please contact us to be subscribed again."],
  "confirm-failed": ["Not subscribed yet", "Something went wrong. Please open the link from your email again later."],
  "invalid-signup": ["Signup not accepted", "Check the email address and the newsletters chosen, then try again."],
  "rate-limited": ["Too many signups", "Please try again later."],
  unavailable: ["Signup unavailable", "Please try again later."],
  unsubscribed: ["Unsubscribed", "You are unsubscribed from that newsletter."],
  "unsubscribed-all": ["Unsubscribed", "You are unsubscribed from all newsletters."],
  "invalid-unsubscribe": ["Link not valid", "This unsubscribe link is not valid. Check that the whole address was opened."],
  "unsubscribe-failed": ["Not unsubscribed", "Something went wrong. Please open the link from your email again later."],
};

/** A code or error name only: anything more could carry the token or its URL. */
const warnCheckFailed = (check: string, why: string) => console.warn(`newsletter: ${check} check failed: ${why}`);

/** Asks the plugin, in-process, about a link's token. Undefined if it cannot be asked. */
async function ask(
  url: URL,
  route: "token-status" | "unsubscribe-info",
  check: string,
  input: { token: string } | { newsletter: string },
  locals: PublicPluginRuntimeLocals | undefined,
): Promise<Record<string, unknown> | undefined> {
  const handler = getPublicPluginApiRouteHandler(locals);
  if (!handler) return undefined;
  const request = new Request(new URL(`/_emdash/api/plugins/${PLUGIN_ID}/${route}`, url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  try {
    const result = await handler(PLUGIN_ID, "POST", `/${route}`, request);
    if (result.success) return result.data as Record<string, unknown>;
    warnCheckFailed(check, result.error?.code ?? "unknown");
  } catch (error) {
    warnCheckFailed(check, errorName(error));
  }
  // Pressing the button gives the same answer, so showing it is a safe fallback.
  return undefined;
}

/** Either kind of confirmation link: to a signup kept here, or one carried in the link. */
const isConfirmLink = (token: string) => TOKEN_PATTERN.test(token) || LINK_PATTERN.test(token);

/** The button for a signed unsubscribe link, or null if the link is not this site's. */
async function unsubscribeForm(url: URL, token: string, locals: PublicPluginRuntimeLocals | undefined) {
  // The shape only; the plugin checks the signature. It also keeps the token safe to write into HTML.
  const match = /^u1\.[A-Za-z0-9_-]+\.(_all|[a-z0-9-]+)\.[A-Za-z0-9_-]{43}$/.exec(token);
  if (!match) return null;
  const info = await ask(url, "unsubscribe-info", "unsubscribe-link", { token }, locals);
  if (info && info["valid"] !== true) return null;
  // Only what the link they chose names: an email that offers one newsletter has its own link for all.
  const label = match[1] === "_all" ? "all newsletters" : newsletterName(info, "this newsletter");
  const keptBy = info?.["keptBy"];
  const after =
    typeof keptBy === "string"
      ? `${escapeHtml(keptBy)}, which holds our mailing list, keeps your address, marked as not to be emailed.`
      : "we delete your details and keep only a coded record so that we do not send you anything unless you sign up again.";
  return (
    `<p>Press the button to stop these emails. If this leaves you with no newsletters, ${after}</p>` +
    `<form method="post" action="/_emdash/api/plugins/${PLUGIN_ID}/unsubscribe?token=${token}&amp;from=page">` +
    `<button type="submit">Unsubscribe from ${label}</button></form>`
  );
}

const newsletterName = (info: Record<string, unknown> | undefined, otherwise: string) =>
  typeof info?.["newsletter"] === "string" ? escapeHtml(info["newsletter"]) : otherwise;

/**
 * The page the emails link to, to confirm or to unsubscribe, mounted by `newsletterPages()`. Opening
 * it changes nothing; the visitor has to press a button. A confirmation link already used says so.
 */
export async function GET({ url, locals }: { url: URL; locals?: PublicPluginRuntimeLocals }): Promise<Response> {
  let token = url.searchParams.get("token");
  let result = url.searchParams.get("result") ?? "";
  const unsubscribeToken = url.searchParams.get("unsubscribe");
  if (token && isConfirmLink(token)) {
    if ((await ask(url, "token-status", "used-link", { token }, locals))?.["used"] === true) {
      token = null;
      result = "already-confirmed";
    }
  }
  let status = 200;
  let title: string;
  let content: string;
  const buttons = unsubscribeToken === null ? null : await unsubscribeForm(url, unsubscribeToken, locals);
  if (buttons) {
    title = "Unsubscribe";
    content = buttons;
  } else if (unsubscribeToken !== null) {
    status = 404;
    const [heading, text] = MESSAGES["invalid-unsubscribe"]!;
    title = heading;
    content = `<p>${text}</p>`;
  } else if (token && isConfirmLink(token)) {
    title = "Confirm your subscription";
    content =
      `<form method="post" action="/_emdash/api/plugins/${PLUGIN_ID}/confirm">` +
      `<p>Press Confirm to agree to what the email that brought you here describes.</p>` +
      `<input type="hidden" name="token" value="${token}"><button type="submit">Confirm</button></form>`;
  } else {
    const message = token === null && Object.hasOwn(MESSAGES, result) ? MESSAGES[result] : undefined;
    const [heading, text] = message ?? MESSAGES["invalid-link"]!;
    status = message ? 200 : 404;
    title = heading;
    content = `<p>${text}</p>`;
    // Name the one newsletter they chose, even where it was their last and so ended everything.
    const chosen = url.searchParams.get("newsletter") ?? "";
    if (message && (result === "unsubscribed" || result === "unsubscribed-all") && /^[a-z0-9-]{1,32}$/.test(chosen)) {
      const info = await ask(url, "unsubscribe-info", "newsletter-name", { newsletter: chosen }, locals);
      content = `<p>You are unsubscribed from ${newsletterName(info, "that newsletter")}.</p>`;
    }
  }
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">` +
    `<title>${title}</title><style>:root{color-scheme:light dark}body{font-family:system-ui,sans-serif;` +
    `max-width:30rem;margin:4rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1.5rem}</style></head>` +
    `<body><main><h1>${title}</h1>${content}<p><a href="/">Back to the site</a></p></main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // "no-referrer" would make the browser send "Origin: null", which EmDash rejects.
      "referrer-policy": "same-origin",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

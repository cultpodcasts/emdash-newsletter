import { TOKEN_PATTERN } from "./crypto.js";
import { PLUGIN_ID } from "./plugin.js";

const MESSAGES: Record<string, [title: string, text: string]> = {
  "check-email": ["Check your email", "If there is a signup to confirm, we have emailed you a link. If none arrives, you may already be subscribed or have been emailed recently."],
  confirmed: ["Subscription confirmed", "You are subscribed."],
  "invalid-link": ["Link not valid", "This link has expired or has already been used. If you have already pressed Confirm, you are subscribed. Otherwise sign up again."],
  "invalid-signup": ["Signup not accepted", "Check the email address and the newsletters chosen, then try again."],
  "rate-limited": ["Too many signups", "Please try again later."],
  unavailable: ["Signup unavailable", "Please try again later."],
};

/**
 * The page the confirmation email links to, mounted by `newsletterPages()`. Opening it changes
 * nothing; the visitor has to press the button.
 */
export function GET({ url }: { url: URL }): Response {
  const token = url.searchParams.get("token");
  const result = url.searchParams.get("result") ?? "";
  let status = 200;
  let title: string;
  let content: string;
  if (token && TOKEN_PATTERN.test(token)) {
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

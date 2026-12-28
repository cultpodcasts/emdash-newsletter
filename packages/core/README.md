# @cultpodcasts/emdash-newsletter

Newsletter plugin for [EmDash CMS](https://github.com/emdash-cms/emdash) 1.8. Subscriber addresses stay in your own database, whichever one EmDash is using: the plugin reads and writes only through EmDash's plugin storage and settings.

**Works now:** several newsletters, signup, confirmation by email, the provider interface.
**Not yet:** unsubscribe links, real providers, sending newsletters, list management, MCP tools. Do not invite real subscribers until unsubscribe links exist.

## Set up

No provider ships with this package, and the provider packages are not written yet. Signup answers "unavailable" until the site passes one in, from a module of its own:

```ts
// src/newsletter.ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { myProvider } from "./my-provider";

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { providers: [myProvider] });
```

```js
// astro.config.mjs
import { fileURLToPath } from "node:url";
import { newsletter } from "@cultpodcasts/emdash-newsletter";
import { newsletterPages } from "@cultpodcasts/emdash-newsletter/astro";

export default defineConfig({
  integrations: [
    emdash({
      // ...
      plugins: [newsletter({ entrypoint: fileURLToPath(new URL("./src/newsletter.ts", import.meta.url)) })],
    }),
    newsletterPages(), // the confirmation page at /newsletter
  ],
});
```

Then, in the EmDash admin:

1. Make sure the site URL is set. Confirmation links use it, never the request's host.
2. In the plugin's settings, choose the provider and enter the from address and the provider's keys.

Keys are `secret` settings, which EmDash encrypts. That needs `EMDASH_ENCRYPTION_KEY` to be set.

## Options

| Option | Default | Meaning |
|--------|---------|---------|
| `newsletters` | `[{ id: "weekly", name: "Weekly round-up" }]` | What people can sign up to. The first is used when a signup names none. Never change an `id`. |
| `pagePath` | `/newsletter` | Confirmation and result page. Pass the same value to `newsletterPages()`. |
| `confirmHours` | 48 | How long a confirmation link works. |
| `resendMinutes` | 10 | Shortest gap between two emails to one address. |
| `emailsPerAddressPerDay` | 3 | Most emails to one address in 24 hours. |
| `signupsPerIpPerHour` | 5 | Signups from one IP address (IPv6: one /64). |
| `signupsPerHour` | 100 | Signups from everyone together. |

## Signup form

The plugin does not add a form to your pages. A plain HTML form works:

```html
<form method="post" action="/_emdash/api/plugins/emdash-newsletter/signup-form">
  <label>Email <input type="email" name="email" required></label>
  <label><input type="checkbox" name="newsletter" value="weekly" checked> Weekly round-up</label>
  <!-- Trap for bots: keep it, hidden from people. -->
  <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
  <button>Subscribe</button>
</form>
```

It redirects to `pagePath` with `?result=` set to `check-email`, `invalid-signup`, `rate-limited` or `unavailable`.

From a script, POST JSON to `/_emdash/api/plugins/emdash-newsletter/signup`:

```json
{ "email": "reader@example.org", "newsletters": ["weekly"] }
```

Success is `{ "success": true, "data": { "ok": true } }`. Errors are `INVALID_EMAIL` or `INVALID_NEWSLETTER` (400), `RATE_LIMITED` (429), `SEND_FAILED` (502) and `UNAVAILABLE` (503).

To build the confirmation page yourself, leave out `newsletterPages()`. The link is `pagePath?token=...`; post `token` as a form field to `/_emdash/api/plugins/emdash-newsletter/confirm` from a button. That redirects to `pagePath?result=confirmed` or `invalid-link`. Do not give that page `Referrer-Policy: no-referrer`: the browser then sends `Origin: null` and EmDash rejects the post.

## How signup is protected

- New, waiting and subscribed addresses get the same answer and the same work, so the form does not reveal who is subscribed. A subscribed address gets a "you are already subscribed" email instead of a link.
- Confirming takes a button press, so mail scanners that open links confirm nothing.
- Tokens are random, stored only as a hash, work once and expire. A newer link replaces the older one.
- Resend limits per address, and hourly limits per IP and overall. The IP limit needs EmDash to know the visitor's address: that is automatic on Cloudflare; elsewhere set `trustedProxyHeaders`.
- The overall limit caps what abuse can make you send, at the price that a flood can block signups for up to an hour. For more, put a rate limiting rule in front of the routes.
- Addresses that are never confirmed are deleted after their link expires, as later signups come in.

## Writing a provider

Implement `EmailProvider`:

```ts
import type { EmailProvider } from "@cultpodcasts/emdash-newsletter";

export const myProvider: EmailProvider = {
  id: "example",
  name: "Example Mail",
  allowedHosts: ["api.example.com"],
  settings: { apiKey: { type: "secret", label: "API key" } },
  async send(message, { settings, fetch }) {
    const response = await fetch("https://api.example.com/send", {
      method: "POST",
      headers: { authorization: `Bearer ${settings.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (!response.ok) throw new Error(`Example Mail answered ${response.status}`);
    return {};
  },
};
```

`createFakeProvider()` from `@cultpodcasts/emdash-newsletter/testing` keeps messages in memory for tests.

## Stored data

The plugin's `subscribers` collection holds one document per address: the address, `status` (`pending` or `active`), confirmed subscriptions with their times, the hash of any outstanding token, and the times of recent emails. `counters` holds the rate limit counts; IP addresses are hashed.

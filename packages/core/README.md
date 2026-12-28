# @cultpodcasts/emdash-newsletter

Newsletter plugin for [EmDash CMS](https://github.com/emdash-cms/emdash) 1.8. Subscriber addresses stay in your own database, encrypted, whichever database EmDash is using: the plugin reads and writes only through EmDash's plugin storage and settings.

**Works now:** several newsletters, signup, confirmation by email, consent records, the transport interface.
**Not yet:** unsubscribe links, real transports, sending newsletters, list management, export and erasure of one person, MCP tools. Do not invite real subscribers until unsubscribe links exist.

## Set up

No transport ships with this package, and the transport packages are not written yet. Signup answers "unavailable" until the site passes one in, from a module of its own:

```ts
// src/newsletter.ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { myTransport } from "./my-transport";

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { transports: [myTransport] });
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
      plugins: [
        newsletter({
          entrypoint: fileURLToPath(new URL("./src/newsletter.ts", import.meta.url)),
          privacyUrl: "/privacy",
        }),
      ],
    }),
    newsletterPages(), // the confirmation page at /newsletter
  ],
});
```

Then:

1. Set `EMDASH_ENCRYPTION_KEY` as a secret of the site (`npx emdash secrets generate` makes one). Signup is refused without it. It encrypts addresses and transport keys, so keep a copy somewhere safe: without it they cannot be read.
2. Make sure the site URL is set. Confirmation links use it, never the request's host. EmDash reads it when the server starts, so restart after first-time setup.
3. In the plugin's settings in the admin, choose the transport and enter the from address and the transport's keys.
4. Set up the [scheduled purge](#scheduled-purge) and a [per-visitor limit](#limiting-abuse).

### Changing the key

`EMDASH_ENCRYPTION_KEY` takes a comma-separated list: the first key is used for new subscribers, and existing ones are still found and read with the key they were stored under. **Keep every old key for as long as records made under it exist.** Removing one makes those addresses unreadable. There is no tool yet to move records to a new key.

Change the keys on every running instance at once, not in a gradual rollout: instances with and without a new first key can each make a record for the same address.

## Options

| Option | Default | Meaning |
|--------|---------|---------|
| `newsletters` | `[{ id: "weekly", name: "Weekly round-up" }]` | What people can sign up to. A signup must name at least one. Never change an `id`. |
| `consent` | version `1` | `{ version, text }`: the wording shown in the confirmation email, and saved by version with each consent. Change `version` whenever `text` changes. |
| `privacyUrl` | none | Your privacy notice, a URL or site path, linked from emails. |
| `pagePath` | `/newsletter` | Confirmation and result page. Pass the same value to `newsletterPages()`, or the emailed link will not be found. |
| `confirmHours` | 48 | How long a confirmation link works, at most 168. |
| `resendMinutes` | 10 | Shortest gap between two emails to one address. |
| `emailsPerAddressPerDay` | 3 | Most emails to one address in 24 hours. Past it, a signup sends nothing, and a newsletter not asked for before is not recorded, though the visitor still sees "check your email". |
| `signupsPerHour` | 100 | Signups from everyone together. |

Options are built into the site's code. Never put a key or secret in them.

## Signup form

The plugin does not add a form to your pages. A plain HTML form works:

```html
<form method="post" action="/_emdash/api/plugins/emdash-newsletter/signup-form">
  <label>Email <input type="email" name="email" required></label>
  <label><input type="checkbox" name="newsletter" value="weekly" required> Email me the Weekly round-up</label>
  <p>You can unsubscribe at any time. <a href="/privacy">Privacy notice</a></p>
  <!-- Trap for bots: keep it, hidden from people. -->
  <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
  <button>Subscribe</button>
</form>
```

Do not tick a newsletter for the visitor: a pre-ticked box is not consent under GDPR.

It redirects to `pagePath` with `?result=` set to `check-email`, `invalid-signup`, `rate-limited` or `unavailable`.

From a script, POST JSON to `/_emdash/api/plugins/emdash-newsletter/signup`:

```json
{ "email": "reader@example.org", "newsletters": ["weekly"] }
```

Success is `{ "success": true, "data": { "ok": true } }`. Errors are `INVALID_EMAIL` or `INVALID_NEWSLETTER` (400), `RATE_LIMITED` (429), `SEND_FAILED` (502) and `UNAVAILABLE` (503).

To build the confirmation page yourself, leave out `newsletterPages()`. The link is `pagePath?token=...`; post `token` as a form field to `/_emdash/api/plugins/emdash-newsletter/confirm` from a button. That redirects to `pagePath?result=confirmed` or `invalid-link`. Do not give that page `Referrer-Policy: no-referrer`: the browser then sends `Origin: null` and EmDash rejects the post.

## Scheduled purge

Addresses that are never confirmed are deleted within 7 days of the signup, sooner once the link has expired. An EmDash plugin task does this every 15 minutes. A run works for at most 20 seconds and leaves any rest to the next. It is created with the first signup.

- On Node, EmDash runs the task itself.
- On Cloudflare, tasks run only if the site's Worker has a `scheduled()` handler and a Cron Trigger. Use EmDash's Worker entry, `@emdash-cms/cloudflare/worker`, and add `"triggers": { "crons": ["*/5 * * * *"] }` to the Wrangler config. **Without this the 7-day limit is not kept** on a quiet site.

Signups also purge a batch once an hour, as a backstop.

## Limiting abuse

The plugin stores nothing about visitors' IP addresses, so **it has no per-visitor limit of its own**. It limits emails per address and signups overall. One client can therefore use up the hourly allowance, which blocks other signups for up to an hour and sends that many confirmation emails.

Add a per-visitor control in front of `POST /_emdash/api/plugins/emdash-newsletter/signup*`:

- a [Cloudflare rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/), or
- [Turnstile](https://developers.cloudflare.com/turnstile/), checked by your own code or a Worker rule. The plugin does not verify Turnstile tokens.

## How signup is protected

- New, waiting and subscribed addresses get the same answer, so the form does not say who is subscribed. A subscribed address gets a "you are already subscribed" email instead of a link. A request inside the resend limits sends nothing and answers faster, which shows that the address was emailed recently.
- Confirming takes a button press, so mail scanners that open links confirm nothing.
- Tokens are random and work once. A resend carries the same link, so an earlier email still works; asking for more newsletters makes a new link.
- A transport has 10 seconds to answer. A failed send counts towards the limits and can be retried after a minute. Until a send succeeds, further requests are answered with `SEND_FAILED`, not "check your email".
- When a request adds a newsletter, the new link replaces the old one before the email is sent. If that send fails, the earlier link no longer works; trying again sends the new one.

## Writing a transport

Implement `EmailTransport`:

```ts
import type { EmailTransport } from "@cultpodcasts/emdash-newsletter";

export const myTransport: EmailTransport = {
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

Turn off open and click tracking at the delivery service. `createFakeTransport()` from `@cultpodcasts/emdash-newsletter/testing` keeps messages in memory for tests.

## Stored data

The plugin's `subscribers` collection holds one document per address:

- its id, a keyed hash (HMAC) of the address;
- the address, encrypted (AES-GCM), and which key was used;
- `status` (`pending` or `active`);
- per newsletter, the consent: when it was asked for and confirmed, the wording version, and whether it came from the HTML form or JSON;
- while a confirmation is outstanding, the token as a hash and encrypted;
- times of recent emails.

`counters` holds one hourly total. No names, IP addresses or tracking data are stored.

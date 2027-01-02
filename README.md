# emdash-newsletter

A newsletter signup plugin for [EmDash CMS](https://github.com/emdash-cms/emdash). It takes signups, confirms them by email (double opt-in), records consent and keeps addresses encrypted in your site's own database.

## Status: in development

It can [preview a round-up, send a test and, once approved, send it to subscribers](#round-up-preview-test-and-send). **Do not invite real subscribers yet:** [bounce and complaint reports](#before-sending-to-real-subscribers) have not been tried with a real service. Nothing has been released to the package feed, and nothing has been sent through a real email service.

| Works now | Not built yet |
|-----------|---------------|
| Several newsletters | |
| Signup by HTML form or JSON | Export to a file, import and bulk actions |
| Confirmation by email, consent records | A time limit for the copies of sent newsletters |
| [Unsubscribing](#unsubscribing) by signed link | |
| Deletion of unconfirmed signups | |
| [Subscriber list in the admin](#subscriber-list): see one person's record, remove them | |
| [One person's data](#one-persons-data): show it to copy, erase it | |
| Interface for email transports, and a fake one for tests | |
| [Round-up preview, test send and approved send](#round-up-preview-test-and-send) | |
| [Bounce and complaint reports](#bounces-and-complaints) (tested only with made-up reports) | |
| [Looking up an address, and lifting a bounce or complaint](#suppressed-addresses) in the admin | |
| Amazon SES, Postmark and Resend transports (tested only against a fake `fetch`) | |
| [MCP tools](#mcp-tools) to prepare, preview and test-send the round-up | |
| [Privacy policy text](#privacy-policy-text) written from the settings | |
| [Subscribers and their delivery records in a Turso/libSQL or Postgres database](#external-subscriber-database) (tried only against local SQLite and a Postgres server in CI) | |
| [Record of unsubscribes and erasures for restores](#record-for-restores) (same) | |

Tried with EmDash 1.8.0 and Astro 7.5.3 on Node, with SQLite. See [what has not been tried](#what-has-not-been-tried).

## Two providers

- **Subscriber provider**: who holds the list. Built in: EmDash's plugin storage, in whatever database your site uses, or an [external Turso/libSQL or Postgres database](#external-subscriber-database). The code reaches the list through a `SubscriberProvider` interface (signup, confirm, used-link check, unsubscribe, suppressions, the admin's list, purge; rules in [`test/subscriber-provider-contract.mjs`](test/subscriber-provider-contract.mjs)), but it is internal: a site cannot plug in a provider of its own. The other kind is a [contact service](#contact-service), which holds the list for you.
- **Email transport**: who sends the email. You pass one or more into the plugin and choose in the admin.

| Email transport | State |
|-----------------|-------|
| [Amazon SES](packages/ses/README.md) (`packages/ses`) | Written; not yet tried against AWS |
| [Postmark](packages/postmark/README.md) (`packages/postmark`) | Written; not yet tried against Postmark |
| [Resend](packages/resend/README.md) (`packages/resend`) | Written; not yet tried against Resend |
| Your own | Works: [write one](#writing-an-email-transport) |

Contact services: [Brevo](packages/brevo/README.md) (`packages/brevo`), [Kit](packages/kit/README.md) (`packages/kit`) and [Mailchimp](packages/mailchimp/README.md) (`packages/mailchimp`). None has been tried against its service. Kit and Mailchimp are not published.

## Install

Needs Node 22.23.5 or later and an EmDash site on EmDash 1.8.0 or a later 1.x (only 1.8.0 has been tried).

**Nothing has been published yet, so the registry steps below cannot work today.** Until a release, build from a clone and install the tarball:

```sh
# in a clone of this repo
npm ci
npm run build
npm pack --workspace @cultpodcasts/emdash-newsletter
npm pack --workspace @cultpodcasts/emdash-newsletter-ses

# in your site, with the paths to the files just made
npm install ../emdash-newsletter/cultpodcasts-emdash-newsletter-0.0.1.tgz ../emdash-newsletter/cultpodcasts-emdash-newsletter-ses-0.0.1.tgz
```

After a release, packages will come from the GitHub Packages npm feed, not npmjs.com. That feed needs a token even for public packages. In your site's `.npmrc`:

```ini
@cultpodcasts:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Set `NODE_AUTH_TOKEN` to a personal access token (classic) with `read:packages`, then `npm install @cultpodcasts/emdash-newsletter @cultpodcasts/emdash-newsletter-ses`. For Postmark or Resend, install `-postmark` or `-resend` in place of `-ses`, here and in the clone steps above. In GitHub Actions, give the job `packages: read` and pass `GITHUB_TOKEN`. Never commit a token.

## Set up

This starts from a working EmDash site. To set up an email service by web console, command line or Terraform, see the [setup guides](docs/setup/README.md).

### 1. Make an email transport

The core package has no transport. For Amazon SES, install `@cultpodcasts/emdash-newsletter-ses`, follow [its README](packages/ses/README.md) and pass `sesTransport()` in step 2 instead; for Postmark, `@cultpodcasts/emdash-newsletter-postmark`, [its README](packages/postmark/README.md) and `postmarkTransport()`; for Resend, `@cultpodcasts/emdash-newsletter-resend`, [its README](packages/resend/README.md) and `resendTransport()`. To try the plugin without an email service, use one that prints each email to the server's log:

```ts
// src/console-transport.ts
import type { EmailTransport } from "@cultpodcasts/emdash-newsletter";

// For trying the plugin out: prints the email instead of sending it.
// The printed link confirms the signup, so never use this on a real site.
export const consoleTransport: EmailTransport = {
  id: "console",
  name: "Console (sends nothing)",
  async send(message) {
    console.log(`To: ${message.to}\nSubject: ${message.subject}\n\n${message.text}`);
    return {};
  },
};
```

### 2. Pass it to the plugin

EmDash loads plugins from a module, so transports are passed in from a file in your site:

```ts
// src/newsletter.ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { consoleTransport } from "./console-transport";

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { transports: [consoleTransport] });
```

### 3. Register the plugin

Add to your existing `astro.config.mjs`. Keep your adapter, database and storage as they are.

```js
import { fileURLToPath } from "node:url";
import { newsletter } from "@cultpodcasts/emdash-newsletter";

export default defineConfig({
  // ...
  integrations: [
    // ...
    emdash({
      // ...
      siteUrl: "http://localhost:4321", // your site's real address in production
      plugins: [
        newsletter({
          entrypoint: fileURLToPath(new URL("./src/newsletter.ts", import.meta.url)),
          privacyUrl: "/privacy", // your own page
        }),
      ],
    }),
  ],
});
```

`siteUrl` is used for the links in emails, never the request's host. EmDash can also take it from the `EMDASH_SITE_URL` environment variable or its own site settings. It is read when the server starts, so restart after setting it in the admin.

### 4. Add the confirmation and unsubscribe page

The emailed links open `/newsletter`. Add the integration that serves it, in `astro.config.mjs`:

```js
import { newsletterPages } from "@cultpodcasts/emdash-newsletter/astro";

export default defineConfig({
  // ...
  integrations: [
    // ...
    newsletterPages(),
  ],
});
```

If you set the plugin's `pagePath`, pass the same one: `newsletterPages({ pagePath: "/subscribe" })`.

Opening a link that has already been used says "Already confirmed". The page asks the plugin through the `locals.emdash` that EmDash gives Astro pages, so it has to be served by the same site.

To add the page yourself instead, leave the integration out and re-export it:

```ts
// src/pages/newsletter.ts
export { GET } from "@cultpodcasts/emdash-newsletter/page";
export const prerender = false;
```

### 5. Set the encryption key

```sh
npx emdash secrets generate
```

Put the result in `EMDASH_ENCRYPTION_KEY`, as a secret of the site: an environment variable on Node, `wrangler secret put EMDASH_ENCRYPTION_KEY` on Cloudflare. Signup is refused without it. It encrypts addresses and the transport keys entered in the admin, so keep a copy somewhere safe: without it they cannot be read. Never commit it.

### 6. Fill in the settings

In the admin, open **Plugins**, then the newsletter plugin's settings (`/_emdash/admin/plugins-manager/emdash-newsletter/settings`).

| Setting | Needed | |
|---------|--------|-|
| Email transport | Only with more than one | With one transport it is used without being chosen, and the list shows blank. |
| From address | Yes | Must be one your email service lets you send from. |
| From name | No | The name you do business under. It is also the sender's name on the signup form and in emails; without it the site's name is used. **Needed if the site has no name**: with CASL on, signup is refused, and newsletters would name no sender. |
| Meet CASL (Canada's anti-spam law) | No, on by default | Switch it off and signup needs no postal address or contact, and the signup notice and signup emails leave out CASL's details. **With it off, your site does not meet CASL for Canadian recipients.** |
| Meet CAN-SPAM (US anti-spam law) | No, on by default | Switch it off and a newsletter can be sent without a postal address, unless CASL is on and still needs one. **With it off, your site does not meet CAN-SPAM for US recipients.** Every newsletter keeps its sender's name and unsubscribe links. |
| Test address | For test sends | The only place a test newsletter goes. |
| Postal address | To send while CAN-SPAM or CASL is on; with CASL on, to sign up | A mailing address, printed in every newsletter when set and, with CASL on, on the signup form and signup emails. |
| Contact email or web address | With CASL on | An email address or an `http(s)` address where people can reach you, shown beside the postal address. Not used with CASL off. |
| Fields of each transport | As that transport requires | Fields of type `secret` are stored encrypted by EmDash. |

**Upgrading a site that already takes signups:** set the postal address and contact first (or switch CASL off), or signup is refused. A newsletter approved before the upgrade keeps its stored copy, so it is sent, or resumed, without a contact; a confirmation link sent before still confirms, from an email without these details.

### 7. Add a signup form

The plugin does not add a form to your pages. Put one where you like, in a page the site renders on request:

```astro
---
import { newsletterSignupNotice } from "@cultpodcasts/emdash-newsletter/signup-notice";
export const prerender = false;
const notice = await newsletterSignupNotice(Astro.locals, Astro.url);
---
{notice && (
  <form method="post" action="/_emdash/api/plugins/emdash-newsletter/signup-form">
    <label>Email <input type="email" name="email" required></label>
    <label><input type="checkbox" name="newsletter" value="weekly" required> Email me the Weekly round-up</label>
    {notice.text.map((sentence) => <p>{sentence}</p>)}
    <p><a href="/privacy">Privacy notice</a></p>
    <!-- Trap for bots: keep it, hidden from people. -->
    <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
    <button>Subscribe</button>
  </form>
)}
```

**Keep the notice beside the button.** It names you, gives your postal address and contact, and says that consent can be withdrawn, which Canada's anti-spam law (CASL) asks of a request for consent. The plugin cannot check that your form shows it. It is `null` until the sender, postal address and contact are set, and signup is refused until then, so show no form. With CASL switched off it is not `null`: its `text` is empty and the form shows as usual. Without Astro, `GET /_emdash/api/plugins/emdash-newsletter/signup-notice` answers `{ "success": true, "data": { "sender": { "name", "postalAddress", "contact" }, "text": [...] } }`, or `UNAVAILABLE` (503).

With CASL on, the same name, address, contact and withdrawal statement are at the foot of the confirmation and "already subscribed" emails; newsletters carry the name, address and contact beside their unsubscribe links. Keep the contact working: Canada's official guidance says for at least 60 days after each email. This follows the CRTC regulations [SOR/2012-36 as published in 2012](https://gazette.gc.ca/rp-pr/p2/2012/2012-03-28/html/sor-dors36-eng.html), sections 2 and 4; later amendments and the Act itself have not been checked, and it is not legal advice.

Do not tick a newsletter for the visitor: a pre-ticked box is not consent under GDPR.

Submit it, open the link in the email (with the console transport, in the server's log) and press **Confirm**.

### 8. Before going further

Set up the [scheduled purge](#scheduled-purge) and a [per-visitor limit](#limiting-abuse).

## Options

Passed to `newsletter()`. They are built into the site's code: never put a key or secret in them.

| Option | Default | Meaning |
|--------|---------|---------|
| `entrypoint` | the package itself, which has no transport | Your module from step 2. |
| `newsletters` | `[{ id: "weekly", name: "Weekly round-up" }]` | What people can sign up to. An `id` is 1 to 32 lower-case letters, digits or hyphens; never change one. |
| `consent` | version `1` | `{ version, text }`: the wording shown in the confirmation email. Only the version is saved with each consent, so keep a record of each wording and change `version` whenever `text` changes. |
| `privacyUrl` | none | Your privacy notice, an http(s) URL or a site path, linked from emails. |
| `privacy` | `{}` | Facts for the [privacy policy text](#privacy-policy-text) that the code cannot know. |
| `pagePath` | `/newsletter` | Path of the confirmation page. `newsletterPages()` (or your page file) must match it. |
| `confirmHours` | 48 | How long a confirmation link works, at most 168. |
| `resendMinutes` | 10 | Shortest gap between two emails to one address. A signup naming another newsletter is still emailed. [Unsubscribing starts it again](#unsubscribing-resets-the-email-limits). |
| `emailsPerAddressPerDay` | 3 | Most emails to one address in 24 hours. Past it a signup sends and records nothing new, though the visitor still sees "check your email". [Unsubscribing starts it again](#unsubscribing-resets-the-email-limits). |
| `signupsPerHour` | 100 | Signups from everyone together. |
| `roundupCollection` | `posts` | Collection whose published posts can be made into a newsletter. |
| `roundupField` | `content` | Its Portable Text field. |
| `sendBatchSize` | 5 | Most subscribers emailed in one run of a send, 1 to 100. See [batches and limits](#batches-and-limits). |

## Using the routes from code

POST JSON to `/_emdash/api/plugins/emdash-newsletter/signup`:

```json
{ "email": "reader@example.org", "newsletters": ["weekly"] }
```

Success is `{ "success": true, "data": { "ok": true } }`. Errors are `{ "success": false, "error": { "code", "message" } }` with `INVALID_EMAIL` or `INVALID_NEWSLETTER` (400), `RATE_LIMITED` (429), `SEND_FAILED` (502) or `UNAVAILABLE` (503).

The HTML form route instead redirects to `pagePath?result=` `check-email`, `invalid-signup`, `rate-limited` or `unavailable`.

The unsubscribe links are `pagePath?unsubscribe=...`. To build your own page, post a form to `/_emdash/api/plugins/emdash-newsletter/unsubscribe?token=...&from=page`, adding `&all=1` for every newsletter; it redirects to `pagePath?result=` `unsubscribed`, `unsubscribed-all`, `invalid-unsubscribe` or `unsubscribe-failed`. Where one newsletter was chosen, the first two add `&newsletter=` and its id (`unsubscribed-all` then means it was the last one). Without `from=page` a POST is answered 200, 400 or 503 and no redirect. To check a link and name its newsletter before a button is pressed, post `{ "token" }` as JSON to `unsubscribe-info`; to name the newsletter in the redirect, post `{ "newsletter" }`, its id.

To build your own confirmation page: the link is `pagePath?token=...`; post `token` as a form field, from a button, to `/_emdash/api/plugins/emdash-newsletter/confirm`. That redirects to `pagePath?result=confirmed`, `already-confirmed`, `invalid-link` or `unavailable`. To say before the button is pressed that a link was already used, post `{ "token" }` as JSON to the `token-status` route, which answers `{ "success": true, "data": { "used": true } }`, or `false` for `used`. Do not give that page `Referrer-Policy: no-referrer`: the browser then sends `Origin: null` and EmDash rejects the post.

## External subscriber database

The list, and everything else kept about a subscriber, can be kept in a [Turso](https://turso.tech)/libSQL or [Postgres](#postgres) database instead of your site's own, with [`@cultpodcasts/emdash-newsletter-sql`](packages/sql/README.md). **Tried only against local SQLite and a Postgres server in CI: never a Turso account, a hosted Postgres, Hyperdrive or on Cloudflare.**

For Turso, install the package and a libSQL client, and pass the store in the file where you [pass the transport](#2-pass-it-to-the-plugin). On Cloudflare, with the URL and token as Worker secrets:

```ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { libsqlSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";
import { sesTransport } from "@cultpodcasts/emdash-newsletter-ses";
import { createClient } from "@libsql/client/web";
import { env } from "cloudflare:workers";

export const createPlugin = (options: NewsletterOptions) => {
  const client = createClient({ url: env.NEWSLETTER_DATABASE_URL, authToken: env.NEWSLETTER_DATABASE_TOKEN });
  return createNewsletterPlugin(options, { transports: [sesTransport()], subscriberStore: libsqlSubscriberStore(client) });
};
```

### Postgres

Use `postgresSubscriberStore` with [`pg`](https://node-postgres.com). In a long-running Node server, give it a pool:

```ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { postgresSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";
import { sesTransport } from "@cultpodcasts/emdash-newsletter-ses";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.NEWSLETTER_DATABASE_URL, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
// Without a listener, a dropped idle connection stops Node. The message is left out: it can name the server.
pool.on("error", () => console.error("newsletter database connection lost"));

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { transports: [sesTransport()], subscriberStore: postgresSubscriberStore(pool) });
```

On Cloudflare, connect through [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) (binding `HYPERDRIVE`, compatibility flag `nodejs_compat`, `pg` 8.16.3 or later). A Worker cannot share a connection between requests, so give the store a client that opens one for each query, and use it in place of the pool above:

```ts
import { env } from "cloudflare:workers";

const database = {
  async query(text: string, values: unknown[]) {
    const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
    await client.connect();
    try {
      return await client.query(text, values);
    } finally {
      await client.end();
    }
  },
};
```

- **Turn Hyperdrive's query caching off** for this database (`npx wrangler hyperdrive update <id> --caching-disabled`). A cached read could say that someone who has just unsubscribed still wants the email. As a second guard each read calls `now()`, which Cloudflare documents as never cached; neither has been tried here.
- **Connect to the primary**, not a read replica, and require TLS where the connection leaves the machine.
- **Tables** are created on first use in the first schema of the connection's `search_path`. The user then needs `USAGE` on that schema and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on them; to create them it also needs `CREATE` on the schema, which Postgres 15 and later do not give on `public` by default.
- **Isolation:** the store expects read committed, Postgres's default. Under repeatable read or serializable, the loser of two simultaneous writes to one record is still told it was not written, but other statements can fail now and then, which is answered as "unavailable".
- **Deleted and replaced rows** stay in Postgres's files until it vacuums the table, and in its write-ahead log and backups for as long as those are kept. Addresses in them are encrypted.

### Either database

The examples and notes below apply to Turso and Postgres alike.

- **Credentials** stay in your secrets and your own code. The plugin has no option or setting for them, and logs only the kind of a database error.
- **The tables** `newsletter_subscribers`, `newsletter_deliveries`, `newsletter_cleanups` and `newsletter_send_positions` are created on first use. Use a database of its own, or one where those names are free, and give the client the primary URL, not an embedded replica.
- **What is in it** is what the [`subscribers`, `deliveries` and `cleanups` collections](#privacy-behaviour) would hold: addresses encrypted, under a keyed hash, and delivery records under that hash. Also how far through the list each send has got, which names a subscriber. The encryption key stays with the site, not in that database.
- **What stays in your site's database** holds nothing about a subscriber: settings, sends (the approved email, the admin who approved it and counts), the signup counter and the privacy texts.
- **Records an earlier build left in your site's database** (delivery records, queued unsubscribes and a send's place in the list) are moved across by the send task, up to 500 records a run, and a little at a time by unsubscribes and the admin pages. **Until all are moved no newsletter is sent**, so that a claim not moved yet cannot be missed (a waiting send says so, and pauses after 10 runs in which moving failed), and meanwhile **Erase their data** asks to be run again and **Show their data** says it is not ready. This needs the send task (see [batches and limits](#batches-and-limits)). Stop instances of the earlier build first. Database backups made before the move still hold them.
- **If it cannot be reached** (or does not answer within `timeoutMs`, 10 seconds), signup, confirmation and unsubscribing fail and say so, and a send stalls, saying why, and pauses after 10 runs. Nothing goes to the site's database instead. The Round-up page cannot count what was sent meanwhile. If it fails between an unsubscribe and the queuing of that person's delivery records, those records are left until they [expire](#after-30-days) or are [erased](#one-persons-data).
- **A site that already has subscribers** keeps using its own storage after you pass the store, until you [move the list](#moving-the-list).
- **If both databases hold subscriber records and no move was started** (you added `subscriberStore`, removed it, and added it again), neither is used: signup, confirmation, unsubscribe links (one-click included), the bounce and complaint route, sending and the Subscribers and Suppressions pages answer "unavailable", because acting on one could leave the other standing. Remove `subscriberStore` to use the site's list again. The external database has to be reachable to know which of these it is. The scheduled purge still deletes what was never confirmed, in both.
- **Taking `subscriberStore` away** leaves the external list behind, **including who unsubscribed or bounced**, and the delivery records. [Move the list](#moving-the-list) back first. After a move to the external database, a site no longer given the store refuses the list as unavailable; a list that was never moved there (set up with the store from the start) gives no such warning.
- **Before restoring the external database from a backup, [stop the send task](#stopping-the-send-task), cancel every unfinished send and do not approve it again.** With a [record for restores](#after-restoring-the-subscriber-database), what was unsubscribed or erased since the backup is then applied by itself; without one it is lost. If your site's database is to be restored as well, leave the task stopped until both are restored and every unfinished send is cancelled: running in between, it can delete records just brought back for a send that the second restore shows as unfinished. The restored delivery records do not show who was sent it since the backup. Records it brings back of sends whose records had been [deleted by age](#after-30-days) are deleted again by the send task.
- **Do not go back to an earlier build of this plugin while a send is unfinished**: it looks for delivery records only in the site's storage, so it can send people the same round-up again. Cancel every unfinished send first and do not approve it again.
- **Restoring your site's database to when a send was unfinished can send it twice** if its delivery records have [expired](#after-30-days) since: they are no longer restored with the send. [Stop the send task](#stopping-the-send-task) before restoring either database, leave it stopped until every restore is done, then cancel every send shown as unfinished that had in fact finished, and do not approve it again. The same goes for a send that had been cancelled more than 30 days before: if it is restored as unfinished or without its cancelling time, do not approve it again.
- **While the external database is not in use** (`subscriberStore` taken away, or subscribers in both), the delivery records in it are not expired or counted; a finished send keeps its due date for when it is back.
- **A write that lands after the timeout** (or whose answer is lost) leaves a signup recorded although no email was sent. The visitor sees an error. The record is not marked as sent, so trying again a minute or more later sends the same link. Within that minute it cannot be told from a simultaneous request whose email is on its way, so it is answered "check your email". The attempt counts towards the daily limit.
- **Backups, export and uninstall** of the external database are yours: EmDash's do not cover it.
- **Privacy text:** it says the list is in a database connected to for that purpose. The `privacy` option's `dataLocation` and `backupRetention` are about your site's database; say what you have checked about this one with `libsqlSubscriberStore(client, { dataLocation, backupRetention })`, or the same options to `postgresSubscriberStore`. It does not name the company hosting it, which your own policy should.

### Moving the list

**Subscribers** in the admin says where the list is and can move it, from your site's database to the external one or back, while it stays in use. **Tried only against local SQLite and a Postgres server in CI.**

- **Before you start:** deploy a build with this feature everywhere, with `subscriberStore`, the same `EMDASH_ENCRYPTION_KEY` and the [send task](#batches-and-limits) running. Back up both databases. Instances of an earlier build must be stopped.
- **Move the list to …** starts it. The send task then copies `sendBatchSize` records a run (5 by default, so about 300 an hour), checks each copy, and takes it as moved no sooner than two minutes after the start. **Move some now** does a batch at once. The move sends no email.
- **Meanwhile** signups, confirmations, unsubscribes and bounce and complaint reports work: a record not yet copied is changed where it is, a copied or new one in the new database. **No newsletter is sent** until the list and its delivery records have moved; an unfinished send then starts the list again, and nobody is sent it twice. The admin's list is in two parts, and **Erase their data** and **Show their data** say to try later.
- **What arrives:** every record as it was, addresses still encrypted under the same keys, with its proof of consent, and who unsubscribed, bounced or complained. Delivery records follow once the list has moved.
- **The old copy is kept until you press Delete the old copy.** Nothing is written to it for new signups, but it is still read first on every lookup and count: keep its database reachable, or signups, confirmations and unsubscribes fail, and do not restore it from a backup while it is kept, as its records would then count again. Someone who unsubscribes from everything or is erased meanwhile is cut down there too; anything else in it stays as it was. Delete it once you are satisfied, and remember that database backups still hold it.
- A move cannot be cancelled. To go back, delete the old copy and move the list again.
- **Do not restore either database, or take `subscriberStore` away, during a move.** If the database being moved to cannot be reached, signups and the unsubscribes of copied records fail until it can.

## Contact service

A contact service can hold the list in place of your database. Your email transport still sends every email.

```ts
import { brevoContactService } from "@cultpodcasts/emdash-newsletter-brevo";

createNewsletterPlugin(options, { transports, contactService: brevoContactService() });
```

Fill in its settings in the admin. It cannot be combined with `subscriberStore`.

- **Nothing is given to the service before someone confirms.** What they signed up for travels encrypted in the link. Your database keeps a code calculated from the address and when it was emailed, no address.
- **Your database still keeps** bounces, complaints and unsubscribes, as codes, and delivery records against the service's id for each person.
- **Someone already subscribed** who signs up again is asked to confirm, as anyone is: the service is not asked about an unconfirmed address.
- **A send** goes to those the service lists with proof of consent from before you approved it, each checked again just before their email, and through its list until nobody new is found. Someone added at the service is not sent to.
- **Erasing** asks the service to delete its contact. Where it will not, or cannot show that it did, the address is blocked there and you are told to delete it in its own screens.
- **The privacy text** names the service. Add what you have checked with `privacy.contactService` (`location`, `agreement`).
- **Moving a list to or from a service is not built.** [Moving the list](#moving-the-list) is between your site's database and an external one only. While your site's storage holds confirmed subscribers, the service is not used: nobody can sign up or confirm, and nothing is sent. Unsubscribing still works. Nor is it used while a move has the list, or part of it, in an external database: there unsubscribing fails too until `subscriberStore` is given again.
- **Do not replace `subscriberStore` with `contactService`.** A list that started in the external database cannot be seen without it: its subscribers, bounces and unsubscribes would be left behind.
- Taking `contactService` out again leaves the list at the service.

## Record for restores

A restored subscriber database has forgotten every unsubscribe, erasure, bounce and complaint made since its restore point. Give the plugin a second database and it notes each of them there too, so that they can be applied again. **It must not be the database that holds the list**, or the restore takes the record back with it. Use the same kind of database as the list: Turso/libSQL, Postgres or Cloudflare D1. **Tried only against local SQLite and a Postgres server in CI: never a Turso account, a hosted Postgres or a D1 database.**

You create the database and set its secrets. Then pass it beside the transport (and `subscriberStore`, if you have one), with [`@cultpodcasts/emdash-newsletter-sql`](packages/sql/README.md):

```ts
import { libsqlRestoreRecord, libsqlSubscriberStore } from "@cultpodcasts/emdash-newsletter-sql";

const list = createClient({ url: env.NEWSLETTER_DATABASE_URL, authToken: env.NEWSLETTER_DATABASE_TOKEN });
const record = createClient({ url: env.NEWSLETTER_RECORD_URL, authToken: env.NEWSLETTER_RECORD_TOKEN });
return createNewsletterPlugin(options, {
  transports: [sesTransport()],
  subscriberStore: libsqlSubscriberStore(list),
  restoreRecord: libsqlRestoreRecord(record),
});
```

- **Others:** `postgresRestoreRecord(client)` takes the same client as `postgresSubscriberStore`, and `d1RestoreRecord(env.NEWSLETTER_RECORD)` a D1 binding. With the list in the site's own database (no `subscriberStore`), the record still goes in one of its own.
- **Table:** `newsletter_restore_record`, created on first use. A database holding `newsletter_subscribers` or EmDash's `_plugin_storage` is refused, checked the first time each instance of the site uses it; a database that shares an account or server with the list is not, and does not protect against losing either.
- **An entry** is the keyed hash of the address, a label for the key that made it, the kind (unsubscribe, erase, bounce or complaint), the newsletter if only one, and the date. Never the address. A repeat moves the date on. Lifting a bounce or complaint deletes that address's bounce and complaint entries.
- **Kept 30 days**, the longest a backup of the list should be kept. The scheduled tasks delete older entries, after applying them a last time, so keep no backup of the list longer than that. The [privacy text](#privacy-policy-text) says what is noted, and **Show their data** includes it. For it also to say where the record is held and how long its backups are kept, give `{ dataLocation, backupRetention }` as the second argument, with only what you have checked.
- **If it cannot be written to,** the person is still taken off the list, but the answer is a failure: the unsubscribe page and one-click answer say so, a bounce report is answered 503 so the service sends it again, and the admin is told. Doing it again records it. Nothing retries on its own, so one that is not repeated is not in the record; the log says `newsletter restore record failed`.
- **If it cannot be read,** no newsletter is sent (the send stalls, says why, and pauses after 10 runs), and signups and confirmations fail.
- **Erase their data** and **Remove from the list** write the entry before making the change. Nothing is written for an address that was never on the list.

**Without it** everything else works the same, and nothing is recorded. After a restore you cannot tell who unsubscribed, was erased, bounced or complained since the restore point, so **do not send to a restored list**. Entries start when you give it: nothing earlier is copied in.

### After restoring the subscriber database

1. [Stop the send task](#stopping-the-send-task), and cancel every unfinished send. Do not approve it again.
2. Restore into a new database and point `subscriberStore` at it. Keep `restoreRecord` where it is, and never restore it at the same time.
3. Start the send task again. Approve only posts first published after the restore.

Nothing has to notice the restore, and nothing waits for it:

- **Before each batch is sent, before a signup and before a confirmation,** the record is asked about the people concerned and applied to them. Someone it names is not emailed, even straight after the restore.
- **The scheduled tasks go through the whole record again and again,** `sendBatchSize` entries a run (the purge every 15 minutes, and the send task every minute when it has nothing else to do), resting an hour after each time through. That reaches those no batch holds, such as erased people and unconfirmed signups. A large record takes a while: 500 entries at 5 a run of the purge alone is about a day.
- **Re-apply now,** on the **Suppressions** page under **Plugins**, does the same number at each press, from the start. It holds nothing up and is safe at any time.

Applying takes off the list what an entry names, up to its date: someone who asked to subscribe again after it stays. The delivery records an unsubscribe or erasure deletes are queued for the send task, which keeps what stops a second copy.

Signups and confirmations made after the restore point are lost. A contact service that holds the list is outside your database, and is not covered by any of this.

## Round-up preview, test and send

In the admin, open **Plugins**, then **Round-up**. Choose one of the 20 latest published posts and a newsletter, then **Preview**. **Send test email** sends it, with `[Test]` before the subject, to the **Test address** setting and nowhere else. **Approve and send to subscribers** is described [below](#approval-and-sending).

- The email is HTML with a plain-text version. The title is the subject. It links to the article, has a fluid layout up to 600px and colours for dark mode.
- Carried over: paragraphs, headings, lists, quotes, links, code, dividers, [images](#images-in-the-round-up) and [videos and social posts](#videos-and-social-posts-in-the-round-up). Other blocks stay on the website, with a note in the email; the preview names them.
- Both versions carry links to unsubscribe from that newsletter and from all, and the [one-click headers](#unsubscribing) on https sites. In a send each subscriber gets their own; in a test the links open the real page, but the buttons change nothing.
- The preview shows the plain text. To see the HTML, send a test: the admin cannot show it.
- The page is for users who can manage plugins (admins). EmDash requires its CSRF header on it. **An API token with the `admin` scope can also call it, including to approve a real send**, so give that scope only to what you would let email your subscribers. It shows counts, never subscribers.
- Only transports that say they can send newsletters are used: [Amazon SES](packages/ses/README.md) and [Postmark](packages/postmark/README.md#streams-and-terms), not [Resend](packages/resend/README.md).

### Images in the round-up

- Image and gallery blocks in the post's text are shown with their alt text (the block's, or else the file's), caption and link. One with a stored width is no wider than the email; one without is given no width, so it is never stretched, but a mail program that ignores `max-width` shows a large one at full size. The plain-text version says `[Image: alt text]` and the caption. A post with images and no text is still refused.
- **Only the website's own picture files** (JPEG, PNG, GIF, WebP, AVIF, by the file name), over https, without a query string. Images on other sites, SVGs, other paths and blocks that give no file address are left out, with the note. So the site URL must be https, and the files must be readable without signing in (EmDash's media file route is public).
- **They are attached to each email**, not linked (save those [too large together](#large-pictures)), so a sent email keeps each picture as approved, and showing it fetches nothing from your website. Approval is bound to the files' contents: replace one after the preview and you are asked to preview again. **A picture cannot be taken out of an email once it is sent**, which matters for photos of people.
- **Metadata is removed** from the attached copy: where and when a photo was taken, the camera, names and comments. Colour profiles, and which way up a JPEG is, are kept. Alt text and captions are part of the email's text.
- **What can be attached:** JPEG, PNG, GIF and WebP from your media library, up to 2 MB a file and 5 MB an email ([what happens past that](#large-pictures)). An image block that names no media library item (only a file address), an AVIF file and the like cannot be: the preview says so, the email cannot be approved, and a test shows the note in its place. So does a file over 2 MB that cannot be made smaller. Some mail programs do not show WebP.
- **Messages are much larger** than with linked pictures, which can affect what your email service charges and how fast it sends.
- A send keeps a copy of its pictures in the plugin's storage until it finishes, or can no longer be approved again.

#### Large pictures

Where the pictures are more than an email holds, **smaller copies** are attached, if your site gives the plugin a way to make them: `resizePicture`, beside your transports. On Cloudflare, with an [Images binding](https://developers.cloudflare.com/images/transform-images/bindings/) (`"images": { "binding": "NEWSLETTER_IMAGES" }` in your Wrangler configuration; transformations may be billed). Give it a name of its own, not `IMAGES`: that is the name Astro's Cloudflare adapter and EmDash use for `/_image`, so a binding called `IMAGES` can also turn on resizing of public pictures for any visitor, which may be billed.

```ts
import { env } from "cloudflare:workers";
import { cloudflareImagesResizer, createNewsletterPlugin } from "@cultpodcasts/emdash-newsletter";

createNewsletterPlugin(options, { transports, resizePicture: cloudflareImagesResizer(env.NEWSLETTER_IMAGES) });
```

**Not tried against Cloudflare**, only a stand-in in the tests. Elsewhere, give a function of the same shape (`PictureResizer`). Copies no wider than 1136 pixels are tried first, then 568 at lower quality; a GIF is left as it is. Originals up to 10 MB are read, one at a time, and about 10 MB of them are kept in memory, so a post with many large photos reads some of them again for each size tried. Only the attached copy is changed, not your library. A preview makes the copies afresh, up to three for each picture, and one request does all of it, so mind your host's limits on a post with very many.

**With no resizer**, or where smaller copies are still too much, the pictures that fit are attached and the rest are **loaded from your website** when the email is opened, as the preview says. Those tell your web server of the opening, and change or go if the file does.

### Videos and social posts in the round-up

- A video (YouTube, Vimeo or your own) or a social post (X, Bluesky, Mastodon) shows as a picture that links to the article, with its name under it, such as `Video on YouTube: A title`. Link previews, gists, audio and other embeds stay on the website, with the note.
- **The picture is the website's own**, attached as other pictures are. A block's holding picture (`poster`) is used if it is one of the site's files and names its media library item (a file address alone is not enough). Otherwise the thumbnail of a YouTube or Vimeo video, or the first picture of a Bluesky post, is copied into your media library when the email is previewed, tested or approved, so that opening the email tells that host nothing. It is copied once and used again, and again if you delete it. Bluesky posts that their author or a label hides from signed-out readers are not copied, and Bluesky is asked again at each preview, test and approval: a picture since hidden or deleted is removed from your library (an email already approved keeps it). At most 20 pictures are copied for one post, and one that could not be had is not asked for again for an hour.
- **Where there is no picture to copy** (X, Mastodon, a video of your own without a `poster`, a copy that failed, or a picture too large or not readable), the email has only the name, as a link to the article.
- For this the plugin declares `media:write`, `media:bytes:read` (to attach pictures) and may reach `i.ytimg.com`, `vimeo.com`, `i.vimeocdn.com`, `public.api.bsky.app`, `cdn.bsky.app` and `video.bsky.app` from your server. Only the address of the embed is sent to them. Your site needs media storage, and you are responsible for having the right to show the pictures.

### Approval and sending

Approving is offered when the transport can send newsletters, the sender is set, there is a postal address while CAN-SPAM or CASL is on (and, with CASL on, a contact), and the site is on https. The admin asks once more before it goes.

- **Approval is for the email you previewed.** It carries a fingerprint of the subject, both bodies, the links, the postal address, the contact, the sender and the transport. If any of those would now differ, it is refused and you preview again.
- **What was approved is kept and sent**, so editing the post afterwards changes nothing. If the transport or sender setting changes during a send, the send pauses.
- **Who gets it:** those who had confirmed that newsletter when it was approved and are still subscribed when their email is about to go.
- **One send per post and newsletter.** Approving again is refused, unless the send was cancelled **less than 30 days ago**; then whoever it already reached is skipped. After 30 days that post can never be sent to that newsletter again, as its [delivery records are deleted](#after-30-days).
- **No subscriber is sent it twice.** Before each email a delivery record is created for that subscriber, only if absent, so repeated, resumed or simultaneous runs cannot both send. The price: an email whose outcome is unknown, or that failed, **is never tried again**. The Round-up page counts both.
- The exception is a refusal that is certainly not about the recipient (sending too fast, quota used up, or the key, account, sender or set-up refused), which SES and Postmark report: that email is tried again later.
- **An email that cannot be made** has not gone, so it is not counted as failed. If it cannot be built, the send pauses at once. If a subscriber's record cannot be read, the others are sent it, and the send then pauses instead of finishing. **Resume** tries again, and pauses again for as long as a record stays unreadable; **Cancel send** gives up on them.
- **A run that stops part way**, leaving an email whose outcome is unknown, pauses the send at the next run, once its two-minute lease has ended. That email is still not tried again; **Resume** sends the rest.
- A send pauses after 5 failures in a row, or 10 runs in a row that could send nothing. **Resume** carries on. **Cancel send** stops it before the next email; one already on its way cannot be taken back. A cancelled send cannot be resumed, only approved again within 30 days.

Not handled: if instances run with different first keys while you [change the key](#changing-the-key), one address can get two records and so two emails.

### Batches and limits

A plugin task runs every minute and sends one batch: at most `sendBatchSize` emails (5 by default, so about 300 an hour), one at a time, starting none after 20 seconds. Each recipient takes about 5 database queries or requests (with an [external subscriber database](#external-subscriber-database), most are requests to it), so size the batch to your host: Cloudflare limits both [per Worker invocation](https://developers.cloudflare.com/workers/platform/limits/), and the free plan allows about 50. Going over the limit part way through can leave a subscriber recorded as "outcome not known" and never sent; the send then [pauses](#approval-and-sending). On Cloudflare the task needs the same [`scheduled()` handler and Cron Trigger](#scheduled-purge) as the purge, at `* * * * *`; without them, use **Send next batch now**.

### Stopping the send task

Do this before [restoring a database](#either-database). The task is a row in the site's database, so restoring that database can bring it back due to run. The steps put its next run in the year 9999, which holds even if the plugin is then enabled in the admin, or a send approved or resumed. Switching the task or the plugin off would not: enabling the plugin switches its tasks on again.

The statement that does this, run in the site's database with that database's own tool (for D1, `npx wrangler d1 execute` with `--remote`):

```sql
UPDATE _emdash_cron_tasks SET next_run_at = '9999-01-01T00:00:00.000Z' WHERE plugin_id = 'emdash-newsletter' AND task_name = 'send-roundup';
```

It changes no row where the task has not been created yet. Do not press **Send next batch now** at any point before the last step.

1. Stop what runs EmDash's scheduled tasks, so that no run is under way. This stops all of them, including the [purge](#scheduled-purge) and EmDash's own.
   - **Node:** stop every instance of the server.
   - **Cloudflare:** set `"triggers": { "crons": [] }` in `wrangler.jsonc` and deploy. Leaving `triggers` out [keeps the ones already deployed](https://developers.cloudflare.com/workers/configuration/cron-triggers/#remove-a-cron-trigger). **Then wait at least 15 minutes**, which the change can take to apply, and check with `npx wrangler tail` that no more scheduled events arrive.
2. Run the statement.
3. Cancel the sends the [restore notes](#either-database) say to cancel before restoring. On Node, start the server for this (the task will not run), then stop every instance again.
4. Restore.
5. Run the statement again, whichever database was restored, before a Node server is started.
6. If the site's database was restored: start the server (Node) and cancel sends as the [restore notes](#either-database) say, enabling the plugin first if it is disabled. Do not approve or resume a send until every restore is done: where the task is not in the restored database, either creates it, due at once.
7. Start the server if it is stopped, or put the Cron Trigger back and deploy. Then let the task run again:

   ```sql
   UPDATE _emdash_cron_tasks SET next_run_at = '2000-01-01T00:00:00.000Z' WHERE plugin_id = 'emdash-newsletter' AND task_name = 'send-roundup';
   ```

   Do this even if no send is left: the task also [deletes old delivery records](#after-30-days) and works [queued unsubscribes](#delivery-records).

These steps follow EmDash 1.8.0's code and Cloudflare's documentation, and have not been tried on a real site.

### Before sending to real subscribers

**Set up and try [bounce and complaint reports](#bounces-and-complaints) first.** Nothing checks that they are set up. Without them:

- An address that hard-bounces or reports a round-up as spam stays subscribed here and is sent every later one, unless your email service suppresses it itself.
- Email services suspend accounts whose bounce or complaint rates are high. Watch the rates in your service's console, and turn on its own suppression list.

With or without them, "sent" means the service accepted the email, not that it arrived.

## MCP tools

An agent can prepare, preview and test-send a round-up through EmDash's MCP server (`/_emdash/api/mcp`). No tool approves, sends a batch or resumes a send: subscribers are sent nothing until the send is [approved](#approval-and-sending) in the admin.

| Tool | Arguments | What it does |
|------|-----------|--------------|
| `emdash-newsletter__roundup_prepare` | none | Lists the 20 latest published posts and the newsletters, and whether a test address is set. |
| `emdash-newsletter__roundup_preview` | `post`, `newsletter` | The subject, sender and plain text, the number of images and of those without alt text, how videos and social posts show, the blocks left out, the number of confirmed subscribers, the status of any send already approved, and why it cannot be sent yet. |
| `emdash-newsletter__roundup_test_send` | `post`, `newsletter` | Sends a test to the **Test address** setting and nowhere else. At most 10 an hour, counting failed attempts, for all tokens together. |

1. An admin switches them on: **Plugins**, then the newsletter plugin, then **Enable plugin MCP tools**. If an upgrade changes the tools, they stop being offered until you switch them off and on again.
2. Give the agent an API token with only the scope `mcp:tools:emdash-newsletter`, made by an admin. Such a token gets these tools and cannot call the plugin's admin pages, so it cannot approve a send. **A token with the `admin` scope can** (see [what an API token can see](#what-an-api-token-can-see)).

The answers hold no subscriber address and nothing about one person, not even the test address or who approved a send. The preview has no HTML: send a test to see it.

## Unsubscribing

No sign-in is needed. The "already subscribed" email and each newsletter have a link for each newsletter they name and one for all newsletters. A link opens a page with one button, for what that link names, and the page afterwards says what was chosen. A confirmation email has no such link: ignoring it is enough.

- **Links** name the subscriber by the keyed hash of their address, never the address, and one newsletter or all, signed with a key derived from `EMDASH_ENCRYPTION_KEY`. They do not expire. Anyone holding one, such as whoever an email was forwarded to, can use it, and a one-newsletter link can also be used to leave all of them, by adding `&all=1` to the address its button posts to. Removing the key that signed a link stops it working.
- **Opening a link changes nothing**, so a mail scanner cannot unsubscribe anyone. It takes a button press, or a mail program's one-click POST.
- **One-click headers.** An email about one newsletter to a subscriber carries `List-Unsubscribe` and `List-Unsubscribe-Post` ([RFC 8058](https://www.rfc-editor.org/rfc/rfc8058)), if the site is on https. An email naming several has none, as the one button could not say which. A transport must pass `headers` on; the SES, Postmark and Resend transports do. Not tried: how mail providers treat them, and whether the sending service's DKIM signature covers them, which they require for the button to appear. A per-visitor rule in front of the plugin's routes must not block these POSTs, which come from the mail provider's servers.
- **One newsletter** removes that consent and any waiting request for it. The person can sign up for it again.
- **All newsletters**, or the last one left, replaces the record with the keyed hash of the address, the key's id and the word `unsubscribed`. An [admin cannot lift this](#suppressed-addresses); only the person can, by [signing up again](#signing-up-again).

### Delivery records

Unsubscribing also deletes the person's [delivery records](#privacy-behaviour) for round-ups that have finished sending: from one newsletter, that newsletter's; from all, or the last one left, every one. It happens however they unsubscribe: by link, by a report from the email service that they unsubscribed there, or by an admin [removing them](#subscriber-list). **A bounce or complaint is not them unsubscribing, and leaves the records.**

| Round-up | What happens to their delivery record |
|----------|---------------------------------------|
| Sent | Deleted. The counts shown for that send drop by one, unless they [are already kept](#after-30-days) |
| Sending, paused, or cancelled less than 30 days ago | Kept, cut to which send and how it ended (no time, no error), because it can still run and must not reach them twice, even if they sign up again. Deleted if the send later finishes, or [30 days after](#after-30-days) it is cancelled |
| Cancelled more than 30 days ago | Deleted once the send task has marked the send as never to be approved again; until then as above |
| An email that may be on its way | Left, and dealt with by a later run of the send task |

The unsubscribe is recorded first and does not depend on this. The request itself finds that person's records by the keyed hash each holds, reading only those and the sends they are of, and changes at most 10 records; the rest, and whatever failed, is queued for the send task (`* * * * *`). That task works through the queue only in runs that find no send to work, so **while a send is going out it waits until the send finishes or pauses**. EmDash may run it in the same invocation as the purge, so on a host with a low query limit a run can still fail; what failed is tried again an hour later. Where the task does not run (no Cron Trigger, see [batches and limits](#batches-and-limits)), what is left stays. Records of people who unsubscribed before this was added are not looked for; [erasing](#one-persons-data) removes them.

### After 30 days

Every delivery record of a round-up is deleted **30 days after it has finished sending** (status "Finished") or **30 days after it is cancelled**, whether or not anyone has unsubscribed. The counts of sent, failed and outcome not known are saved on the send first, so the Round-up page still shows them; they name nobody. A finished send can never be approved or run again, so deleting its records cannot send anyone a second copy.

A cancelled send can be approved again for 30 days. After that approving that post for that newsletter is refused, the preview says why, and the send task marks the send ("Cancelled, cannot be sent again") before it deletes the first record. A send cancelled under an earlier build of this plugin has no cancelling time recorded: its 30 days start when the send task first sees it.

A **restore of the database that holds the records** can bring deleted ones back, so the send task also looks through the sends whose records are already deleted and deletes any it finds: 50 sends and at most 100 records a run, in runs that have nothing else to do, then again an hour later. At one run a minute that is at most 100 records a minute, so a large restore takes hours: 40,000 records, over six. Records of a send that can still run are left.

A round-up that is sending or paused has not finished. **The records of a paused send are kept with no set time limit**, with their times unless that person [unsubscribes](#delivery-records) or is [erased](#one-persons-data).

The send task does this in runs that find no send to work and no queued unsubscribe, for one send at a time and at most 500 records a run. So it waits while a send is going out, and needs the task (see [batches and limits](#batches-and-limits)): without it nothing is deleted by age. A round-up that finished under an earlier build of this plugin has no finishing time recorded, and its records are not deleted by age.

### Unsubscribing resets the email limits

The times of earlier emails are part of the record that unsubscribing from everything deletes, so **the address starts again with no resend gap and a full `emailsPerAddressPerDay`**: it can be emailed more than that many times in 24 hours. The same happens when an admin [removes it](#subscriber-list), when a bounce or complaint is recorded (which also stops all email until it is lifted), and when a signup made after unsubscribing expires unconfirmed. This is deliberate: nothing but the keyed hash is kept.

### Signing up again

Someone who unsubscribed can sign up again with the same form. They are sent a confirmation email like any new address, under the same limits, [counted afresh](#unsubscribing-resets-the-email-limits), and **stay unsubscribed until they press Confirm**. Until then the address is kept encrypted again, with the waiting request, under the status `unsubscribed`; a signup never confirmed is removed by the [purge](#scheduled-purge), leaving only the keyed hash. No link from before the unsubscribe works, and unsubscribing again (an old link still counts) or a report ends the waiting link. Anyone who knows the address can have these confirmation emails sent to it, within `emailsPerAddressPerDay`, which [unsubscribing starts again](#unsubscribing-resets-the-email-limits). A confirmation email has no link that stops further ones.

A **bounce or complaint** still on the address holds the signup back: nothing is sent, the form answers as usual, and an [admin has to lift it](#suppressed-addresses) first. **The email service may also suppress the address itself**, for all its email or for some: then what it covers does not arrive, and nothing here can change that, so remove the suppression at the service. Postmark keeps a list [for each stream](packages/postmark/README.md#bounces-and-complaints), so after an unsubscribe made on its newsletter stream the confirmation email should still arrive, while newsletters stay refused. Where the transport reports such a refusal (Postmark does), the form answers as if the email had gone, and the log has `newsletter email not sent: the email service suppresses the recipient`.

## Bounces and complaints

When the email service reports that an address cannot take email, or that its owner marked a message as spam, the plugin deletes what it holds about the address and keeps only its keyed hash, as for [unsubscribing from everything](#unsubscribing), with `reason` `bounce` or `complaint`. **That address is not emailed again**, not a confirmation either, until an [admin lifts it](#suppressed-addresses). An address with no record is remembered the same way, and so is one that has unsubscribed. If they also unsubscribe from everything, before or after, both are kept (`optedOut`): lifting the report leaves them unsubscribed, and they can then [sign up again](#signing-up-again).

The service posts reports to

```
https://your-site/_emdash/api/plugins/emdash-newsletter/email-events?transport=ses
```

(`postmark`, `resend`), which has to be set up at the service: see [Amazon SES](packages/ses/README.md#bounces-and-complaints), [Postmark](packages/postmark/README.md#bounces-and-complaints) or [Resend](packages/resend/README.md#bounces-and-complaints). **Until then nothing is suppressed**, and the plugin does not check or warn that it is set up.

The route is public, so each transport accepts only what it can authenticate, with a setting entered in the admin. It answers `200` once done, `403` if the request is not authentic, `503` if it could not be handled (including a missing setting), and `404` for a transport without reports. Keep the setting of a transport you have stopped using until its reports have stopped.

**A report answered `503` is not kept for you.** The service decides whether to send it again, and gives up: with its default settings Amazon SNS does so after about a minute, so [set up retries or a dead-letter queue](packages/ses/README.md#bounces-and-complaints); [Postmark](packages/postmark/README.md#bounces-and-complaints) gives up within an hour or so, and [Resend](packages/resend/README.md#bounces-and-complaints) after about a day. A report that is lost suppresses nothing here, so turn on the service's own suppression list as well. A `403` is not sent again by SNS or Postmark.

Anyone can post to the route. A request that is refused is logged as a warning, and costs the reading of one setting. Someone who knows the SES topic ARN, which is not a secret, can also make the site fetch from SNS: a certificate once read is kept, but each URL naming none is tried again. The plugin does not limit these requests itself, as it cannot tell the service from anyone else before checking one, and a limit they all shared would let others shut the reports out. Limit them in front of the site, as for [signup](#limiting-abuse): per visitor, generously enough for the burst of reports that follows a send, and with no bot challenge, which the services cannot answer.

Only permanent bounces and complaints count; a full mailbox or a delay changes nothing. A mail provider that does not tell the service about complaints gives the plugin nothing to act on.

## Subscriber list

In the admin, open **Plugins**, then **Subscribers**. It shows how many are confirmed, not confirmed yet and not emailed, then the confirmed and unconfirmed addresses, newest first, 25 at a time. **View** on a row, or **Look up** with an address, shows what the list holds about one person: when they signed up and, for each newsletter, when it was asked for and confirmed, by which route and under which consent wording.

- **Addresses that unsubscribed, bounced or complained are never listed**, only counted. Looking one up says it is not emailed; a signup waiting after an unsubscribe is shown then, though not listed.
- **Remove from the list**, after asking once more, does what [unsubscribing from everything](#unsubscribing) does: what is held is deleted, except a keyed hash. **An admin cannot undo it**; only the person can, by [signing up again](#signing-up-again). Use it for a request to unsubscribe; for a request to be erased, use [Erase their data](#one-persons-data). It is logged with the user's id, not the address.
- **An admin cannot add or confirm anyone**, and there is no import, export to a file or bulk action.
- The page is on the same private route as Round-up: for users who can manage plugins, with EmDash's CSRF header. An API token gets [the counts only](#what-an-api-token-can-see).
- A record whose key is no longer in `EMDASH_ENCRYPTION_KEY` shows as "Cannot be read".

## One person's data

**View** or **Look up** on the Subscribers page offers two buttons for one address, whether or not the list still holds it. Only a signed-in admin can use them. Check that the request is really from that person first. Both are logged with the user's id, not the address.

**Show their data** shows, as JSON to copy into a file (EmDash's admin offers a plugin no file download): the list record (dates, status, consents, what is waiting, times of recent emails), whether and why it is not emailed, each round-up recorded as sent or tried to them (not those whose records [have been deleted](#after-30-days)), with the outcome and time, and any unsubscribe whose delivery records are still queued. It leaves out the confirmation token and its hashes. A long answer is split into parts.

**Erase their data** does what [Remove from the list](#subscriber-list) does, then erases all their delivery records, including after a bounce or complaint:

| Round-up | What happens to their delivery record |
|----------|---------------------------------------|
| Sent | Deleted. The counts shown for that send drop by one, unless they [are already kept](#after-30-days) |
| Sending, paused, or cancelled less than 30 days ago | Kept, cut to which send and how it ended (no time, no error), because it can still run and must not reach them twice |
| Cancelled more than 30 days ago | Deleted once the send task has marked the send as never to be approved again; until then as above |
| An email that may be on its way | Left, and the admin is told to erase again in a few minutes. The send task also takes it up |

Once nothing is on its way, it also removes what earlier unsubscribes [queued](#delivery-records). It can be run again at any time, such as after a send finishes. It cannot be undone, and it never emails anyone.

**Show their data** also gives, as `retention`, how long things are kept, in the words of the [privacy text](#privacy-policy-text) at that time (Swiss FADP art. 25). It is not a whole answer to an access request: who you are, what you use the data for and who receives it are in your privacy policy.

Neither covers:

- **The keyed hash** that stops the address being emailed, with any bounce or complaint noted on it. It stays.
- **The copies of approved emails** on the site. They hold no address and nothing about a recipient.
- **Database backups**, which this plugin neither makes nor deletes. How long they are kept is up to the site.
- **The email service's** logs and suppression list, the recipient's mailbox, and your host's request logs.
- Records made under a key since removed from `EMDASH_ENCRYPTION_KEY`, which cannot be found by address.

## Suppressed addresses

In the admin, open **Plugins**, then **Suppressions**, and enter an address. It says whether the address is not emailed and why: a **bounce**, a **complaint**, **unsubscribed** (asked for on this site or at the email service, or [removed by an admin](#subscriber-list)), or a bounce or complaint and also unsubscribed. There is no list, as only a keyed hash of each address is kept. Of bounce and complaint, it is the one first reported; where records under different keys differ, a complaint is shown before a bounce.

**Lift suppression** removes a bounce or complaint, after asking once more. **An admin cannot lift an unsubscribe**: there is no button, and the server does not do it. That includes a suppression made by hand at Postmark, which it reports as an unsubscribe. The person themselves can [sign up again](#signing-up-again). Lifting keeps any unsubscribe, subscribes nobody and sends nothing: everything else about the address was deleted when it was suppressed, so they sign up and confirm again. The log records that a suppression was lifted, its reason and the user's id, not the address; nothing else keeps a note of it.

- Lift a complaint only if they ask you to.
- The email service may suppress the address too (SES's account list, Postmark's or Resend's suppressions). Remove it there as well, or the next email to it fails and a report may suppress it here again. So does a report that is delivered again or replayed.
- The page is on the same private route as Round-up: for users who can manage plugins, with EmDash's CSRF header. An API token [cannot look up or lift anything](#what-an-api-token-can-see).

## What an API token can see

A token with the `admin` scope (an API token or an OAuth token) gets counts from the plugin's pages, never an address. **Subscribers** shows it the three totals, **Suppressions** nothing, and it cannot look up, remove or lift. It keeps the Round-up page, approval included.

Counts can still tell it one thing about an address it already has: whether the list knew it. Signing a new address up on the public form adds one to **Not confirmed yet**; signing up one that is already there, unsubscribed, bounced or complained does not. Reading the totals before and after shows which, though the address may then be emailed.

The plugin decides this itself, as EmDash does not tell a route that a token was used: a request counts as a signed-in person's only with EmDash's `X-EmDash-Request: 1` header and no `Authorization` header of any kind. So a site that puts HTTP Basic authentication in front of its admin shows signed-in admins counts only too, as does running the plugin sandboxed.

This stops a token reading the list through the plugin. It does **not** contain someone who holds an `admin` token and sets out to get the list, because EmDash lets that token:

- invite a new admin, or add a passkey to its own user, and then sign in as a person;
- change the email transport's settings, such as its API key, to an account of their own. **The change applies at once, to every email from then on:** confirmation emails, with their links, as people sign up; a send already running, which **a key change does not pause** (only changing the transport or the sender does); and any send approved later, by a person or by the token itself. That account is handed each recipient.

The plugin cannot prevent either; that needs a change in EmDash.

Plugin storage, where the list is, is left out of EmDash's backups, exports and MCP tools as of 1.8.0, and addresses in it are encrypted. Treat an `admin` token as able to do anything an admin can.

## Scheduled purge

A signup that is never confirmed is deleted within 7 days, and usually sooner once its link has expired. The hash of a used token is removed once its link has expired. An EmDash plugin task does both every 15 minutes, changing at most 10 records a run (about 960 a day), working for at most 20 seconds, and leaving any rest to the next run; used-token hashes come last. So that a run stays within a host's query limit, a larger backlog, such as after a flood of signups, takes longer than that to clear. In the minutes the purge is due (:00, :15, :30 and :45), the send task does no delivery-record cleanup or expiry. This widens the margin under a host's limit and does not guarantee it. The task is created by the first signup.

- **Node:** EmDash runs the task itself.
- **Cloudflare:** tasks run only if the Worker has a `scheduled()` handler and a Cron Trigger. EmDash's own entry has one. In `src/worker.ts`:

  ```ts
  export { EmDashWorker as default, EmDashRoom, EmDashRoomSite, PluginBridge } from "@emdash-cms/cloudflare/worker";
  ```

  and in `wrangler.jsonc`, `"main": "./src/worker.ts"` and `"triggers": { "crons": ["* * * * *"] }`. `npx emdash doctor` checks this wiring. **Without it neither the 7-day limit nor the removal of used-token hashes is kept to time** on a quiet site. Not tried with this plugin.

As a backstop, the first signup of each hour also purges one batch of each kind.

## Limiting abuse

The plugin stores nothing about visitors' IP addresses, so **it has no per-visitor limit**. It limits emails per address and signups overall. One client can therefore use up the hourly allowance, which blocks other signups for up to an hour and sends that many confirmation emails.

Add a per-visitor control in front of `POST /_emdash/api/plugins/emdash-newsletter/signup*`, such as a [Cloudflare rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) or a [Turnstile](https://developers.cloudflare.com/turnstile/) check in your own code. The plugin does not verify Turnstile tokens.

## Privacy policy text

The plugin writes the newsletter's part of your privacy policy from the current options and settings: what is kept, who holds the list, which email service sends, how long things are kept, what erasure leaves and how to ask. **It is a draft of facts, not legal advice: have it reviewed.** It has no legal basis for processing, list of legal rights or way to complain to a regulator; those belong to your policy. It names countries data is sent to only if you give them.

It comes as sections of headings, paragraphs and lists, with no numbering or styling, to set inside your own privacy page. A paragraph may have a `link` (`{ url, label }`): **show it after the paragraph's text**. One does, to the UK Information Commissioner's Office on suppression lists. In an Astro page rendered on request:

```ts
import { newsletterPrivacyPolicy } from "@cultpodcasts/emdash-newsletter/privacy";

const policy = await newsletterPrivacyPolicy(Astro.locals, Astro.url);
// null, or { version, updatedAt, sections: [{ id, heading, blocks }] }
// a block is { type: "paragraph", text, link? } or { type: "list", items }
```

The same is at `GET /_emdash/api/plugins/emdash-newsletter/privacy-policy`, which is public. Do not copy the text into a page by hand: it would not follow the settings.

- **Version and date.** `version` changes whenever the text does, whether from a setting, an option or an upgrade of the plugin. `updatedAt` is when this text last became the current one, as the plugin noticed it: when asked for the text or at a confirmation, which can be later than the change behind it. Going back to an earlier text gives the same `version` with a new date. Show the later of it and your own policy's date.
- **Consent records** keep, as `policyVersion`, the version that applied when the signup was confirmed. `?version=` returns that text. If it could not be produced then, the confirmation is kept without one, and the log says so.
- **The email service** is the one chosen now. Someone who confirmed while another was chosen has that version on record.

The `privacy` option supplies what the code cannot know. Anything left out is not claimed. Give only what you have checked.

```js
privacy: {
  dataLocation: "…",      // "That database is held in …."
  backupRetention: "…",   // "Backups are kept for …."
  contact: "privacy@example.org",
  transferCountries: "…",   // "Your personal information is sent to …."
  transferSafeguards: "…",  // "It is protected there by …." Only with transferCountries.
  emailServices: {
    // By transport id, so that changing service does not carry a claim over.
    ses: { location: "…", retention: "…" },
    resend: { trackingOff: true }, // only once tracking is off in the Resend account
  },
},
```

**Before publishing it, check what the text takes for granted:**

- the [scheduled purge](#scheduled-purge) runs, or unconfirmed signups may outlast the 7 days it states;
- the send task runs, or some delivery records [stay after unsubscribing](#delivery-records) and none are deleted [after 30 days](#after-30-days), though the text says they are;
- the email service has been set up to post [bounce and complaint reports](#bounces-and-complaints): the text mentions them once their setting is filled in;
- with a transport of your own, what it says about tracking;
- you check that each request for a copy or erasure is from the person, through the address they signed up with. The text says you do; the plugin cannot do it for you;
- `contact` is an email address if requests are to come by email: only then does the text say to write by email from that address. With a web form, or none, it says only how you check;
- **for Switzerland** (FADP art. 19(4)), `transferCountries` and, where needed, `transferSafeguards` are filled in. Without them the text names no country.

A transport can declare facts with `privacyFacts(settings)`, given its settings except secrets: `{ region?, tracking?: "off" }`. SES declares both, Postmark tracking; Resend has no per-message tracking switch, so declares nothing.

## Privacy behaviour

This describes what the code does. It is not legal advice, and it does not by itself make a site compliant.

The `subscribers` collection holds one document per address:

- its id, a keyed hash (HMAC) of the address;
- the address, encrypted (AES-GCM), and which key was used;
- `status` (`pending` or `active`) and created and updated times;
- per newsletter, the consent: when it was asked for and confirmed, the wording version, whether it came from the HTML form or JSON, and the [privacy text version](#privacy-policy-text) at confirmation;
- while a confirmation is outstanding, the token as a hash and encrypted, and its expiry;
- after a confirmation, a hash of the used token and the expiry its link had, so that opening it again says "already confirmed";
- what the resend limits need: times of recent emails, newsletters just asked for, and whether the last send failed.

After [unsubscribing from everything](#unsubscribing) the document holds only `status: "unsubscribed"` and which key was used, plus `reason` after a [bounce or complaint](#bounces-and-complaints), and `optedOut` if they had also unsubscribed. While [signing up again](#signing-up-again) it also holds what a waiting signup does, including the encrypted address.

For [sending](#approval-and-sending), the `sends` collection holds a copy of each approved email, when and by which user it was approved, and how far it got. The `deliveries` collection holds, per send and subscriber, the keyed hash of the address (indexed, so that one person's records are found without reading the sends), the outcome, the time and, for a failure, the error's name. It holds no address. [Unsubscribing](#delivery-records) and [erasing one person's data](#one-persons-data) delete them, as far as is safe, and all of a finished send's are deleted [after 30 days](#after-30-days), leaving its counts in `sends`. With an [external subscriber database](#external-subscriber-database), `deliveries` and `cleanups` are tables there instead. While some are still to be dealt with, the `cleanups` collection holds the keyed hash, the newsletter, when they unsubscribed and when it is next to be tried.

The `counters` collection holds one hourly total, and `policies` each version of the [privacy text](#privacy-policy-text). The plugin stores no names, IP addresses or open or click tracking.

- The email transport receives each address in order to send to it. Your host's logs may record visitors' IP addresses and the tokens in confirmation and unsubscribe links; that is outside the plugin.
- The used token's hash is kept only until its link would have expired (`confirmHours` after the email, 48 by default, never more than 7 days), then the [scheduled purge](#scheduled-purge) removes it: where that task runs, usually within about 15 minutes, and later if it has a backlog. An expired hash is never answered "already confirmed". It is part of the subscriber's record, so deleting the record removes it too. Only the latest used link is remembered: confirming another one forgets the earlier.
- Confirmed subscribers are kept until they unsubscribe or an admin [removes them](#subscriber-list). Older database backups still hold the encrypted record of someone who has unsubscribed.
- New, waiting and subscribed addresses get the same answer, so the form does not say who is subscribed. A subscribed address gets an "already subscribed" email instead of a link. A request held back by the resend limits answers faster, which can show that the address was emailed recently. The same is true of an address that bounced or complained. One that unsubscribed is answered like a new one.
- Confirming takes a button press, so a mail scanner that only opens links confirms nothing.
- Tokens are random and work once; using one again changes nothing. A resend carries the same link; asking for more newsletters, or new consent wording, makes a new link and the old one stops working, even if the new email fails to send.
- A transport has 10 seconds to answer. A failed send counts towards the limits and can be retried after a minute; so can an attempt never recorded as sent. After a failed send, the answer until then, and once the daily limit is used up, is `SEND_FAILED` (on the form, `unavailable`), not "check your email". The exception is a recipient the email service itself suppresses, answered as sent. An attempt never recorded as sent, which includes an email that went but could not be recorded, gets `SEND_FAILED` too once a minute has passed and the daily limit is used up.

### Changing the key

`EMDASH_ENCRYPTION_KEY` takes a comma-separated list: the first key is used for new subscribers, and existing ones are still found and read with the key they were stored under. **Keep every old key for as long as records made under it exist.** Removing one makes those addresses unreadable, lets an unsubscribed address be signed up again and breaks the unsubscribe links it signed. There is no tool yet to move records to a new key. Change the keys on every running instance at once: instances with and without a new first key can each make a record for the same address.

## Writing an email transport

Implement `EmailTransport` and pass it in as in step 2:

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

The address and body are made up: use your service's API. `send` must throw if the service did not accept the message. Turn off open and click tracking at the service.

If the service refused the email for a reason that is not the recipient and may pass, such as sending too fast, set `retryable: true` on the error and a [send](#approval-and-sending) tries that subscriber again later. Set it only when the email certainly was not accepted: without it they are never tried twice.

Set `suppressedRecipient: true` on an error from `send` if the service refused the message because it suppresses the recipient, so that signup does not show who is suppressed. A transport must also send on `message.headers`: they carry the [one-click unsubscribe](#unsubscribing) headers.

Set `attachments: true` only if `send` passes `message.attachments` on as inline attachments, each under its `contentId`, which the HTML shows as `cid:`; without it, a newsletter with pictures cannot be sent through it.

Set `newsletters: true` only if the service allows newsletters and `send` handles a message marked `newsletter: true` as it requires; without it the plugin sends signup email only.

A transport may also have `checkSettings(settings)`, which throws when a setting is missing or malformed (it may be `async`, and reject). Signup is then answered `UNAVAILABLE` before anything is stored or counted, and the log has the error's `name`, which must not contain a setting's value.

A transport may also have `webhook(request, context)`, for [bounce and complaint reports](#bounces-and-complaints). It gets the request's headers and body and returns `{ address, type }` for each address to stop emailing, `type` being `bounce` (permanent ones only), `complaint` or `unsubscribe`. **It must authenticate the request first**, and throw an error with `rejected: true` if it cannot. Name the settings it needs in `webhookSettings`, so that no others are read for a request.

## Testing

`createFakeTransport()` keeps messages in memory and sends nothing:

```ts
import { createNewsletterPlugin } from "@cultpodcasts/emdash-newsletter";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";

const fake = createFakeTransport();
const plugin = createNewsletterPlugin({}, { transports: [fake] });
// Run a signup through EmDash, then read fake.sent; set fake.failing to make sends fail.
```

The plugin's routes need EmDash to run them. [`test/signup.test.mjs`](test/signup.test.mjs) does that in memory, using EmDash internals that may change.

## Troubleshooting

| Symptom | Cause |
|---------|-------|
| 503 `UNAVAILABLE` | The server log says what is missing or wrong, for example `signup unavailable, missing: site URL, from address`, `signup unavailable, missing: postal address, contact email or web address` or `signup unavailable, check the email transport's settings`. |
| "Check your email" but nothing arrives | A resend limit, an already confirmed address (which gets a different email), or the transport accepted the message and did not deliver it. |
| "Link not valid" | The link expired, is not one of this site's, or was replaced by a newer one. |
| 403 `CSRF_REJECTED` | The post came from another origin. Use a form or script on the site itself. |
| 405 on `signup` or `confirm` | These accept POST only. |
| Unconfirmed signups stay on Cloudflare | No Cron Trigger: see [scheduled purge](#scheduled-purge). |
| 401 or 403 from `npm.pkg.github.com` | Token missing or without `read:packages`. |

## What has not been tried

- Cloudflare Workers, including the Cron Trigger and D1.
- The "Already confirmed" check on opening a link in a running Astro site; the tests stand in for `locals.emdash`.
- A real Turso database, a hosted Postgres, and Hyperdrive. The [external subscriber database](#external-subscriber-database) has been run only on local SQLite and a Postgres 17 server in CI.
- A site whose own database is Postgres. The plugin uses EmDash's plugin storage and settings, so it is not tied to a database, but only SQLite has been run.
- The MCP tools from a real agent or on a running site, and the admin screens for switching them on and making their token; the tests call EmDash's MCP endpoint in process.
- Any real email service, including Amazon SES, Postmark and Resend, and their bounce and complaint reports.
- A send on a running site, its scheduled task, and how long a batch takes against a real service.
- The Subscribers and Suppressions pages in a running admin.
- The Round-up page in a running admin, and how the newsletter looks in real mail programs, on phones or in dark mode.
- Installing from GitHub Packages; the publish workflow has never run.
- EmDash versions other than 1.8.0.

## Development

```sh
npm ci
npm test
npm run pack:check
```

| Folder | Package |
|--------|---------|
| `packages/core` | `@cultpodcasts/emdash-newsletter`, the plugin |
| `packages/ses` | `@cultpodcasts/emdash-newsletter-ses`, the Amazon SES transport |
| `packages/postmark` | `@cultpodcasts/emdash-newsletter-postmark`, the Postmark transport |
| `packages/resend` | `@cultpodcasts/emdash-newsletter-resend`, the Resend transport |

`npm test` includes journeys through a running site with stand-ins for the three email services (`test/e2e.test.mjs`) and the privacy and email rules as tests (`test/privacy-rules.test.mjs`). [`docs/compliance-matrix.md`](docs/compliance-matrix.md) lists which rule each checks and what no test can.

## Publishing

1. Raise `version` in each package you want to release, and merge to `main`. For core, also raise `VERSION` in `packages/core/src/plugin.ts`; a test checks they match.
2. Publish a GitHub release, or run the **Publish packages** workflow on `main`.

All four packages are released; the publish script leaves out any marked `private`. Versions already on the feed are skipped. `npm run publish:github`, which the workflow runs, rebuilds every package from a clean `dist/` first. Versions must be plain `x.y.z`: prereleases are not supported, and a GitHub pre-release does not publish. The transport packages accept core `>=0.0.1 <0.1.0`; raise that range with each breaking core release. After the first publish, check that each package's visibility is public on GitHub.

## Contributing and licence

This repo is public: never commit keys, tokens or subscriber data. Released under the [MIT licence](LICENSE).

# @cultpodcasts/emdash-newsletter-postmark

Postmark email transport for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It sends the plugin's signup emails, one [`POST /email`](https://postmarkapp.com/developer/api/email-api) request each.

**In development. It has never been run against Postmark** ([what that leaves untested](#what-is-untested)). It [handles bounces and complaints](#bounces-and-complaints).

## Use

Install it beside the core package ([how](https://github.com/cultpodcasts/emdash-newsletter#install)), then pass it to the plugin in your site's plugin module:

```ts
// src/newsletter.ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { postmarkTransport } from "@cultpodcasts/emdash-newsletter-postmark";

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { transports: [postmarkTransport()] });
```

The rest of the setup is the plugin's, including `EMDASH_ENCRYPTION_KEY`.

## Settings

In the admin, open **Plugins**, then the newsletter plugin's settings. The From address and name are the plugin's own settings.

| Setting | Needed | |
|---------|--------|-|
| Postmark: Server API token | Yes | On the **API Tokens** tab of a Postmark server. A `secret` setting: EmDash stores it encrypted. Enter it only here. |
| Postmark: Webhook password | For bounce reports | Shared with its [webhooks](#bounces-and-complaints). A `secret` setting. |

## Set up Postmark

1. Create an account and a server.
2. Verify your sending domain (DKIM and Return-Path), or confirm a single sender signature. Use a From address it covers.
3. Copy the server's API token into the setting above.

**A new account is restricted until Postmark approves it**: recipients must be on the same domain as the From address. That is enough for testing signup. Do not ask for approval to reach a real audience until [bounce and complaint reports](#bounces-and-complaints) are set up and tried.

## Bounces and complaints

Postmark does not sign webhooks, so they carry a password:

1. Put a long random password (at least 20 characters, **letters and digits only**, as others can break it in the URL below) in the **Webhook password** setting.
2. For **each** stream used (the transactional one and the broadcast one), add a webhook with the URL `https://newsletter:PASSWORD@your-site/_emdash/api/plugins/emdash-newsletter/email-events?transport=postmark` (or enter the user name and password as its Basic auth), for **Bounce**, **Spam complaint** and **Subscription change**.

Hard bounces, bad addresses, spam complaints and suppressions (including an unsubscribe made at Postmark) suppress the address. Postmark does not retry a `403`, so a wrong password loses the report: check the webhook's activity after setting it up. A report the site could not handle (`503`) is [retried](https://postmarkapp.com/developer/webhooks/webhooks-overview) for under an hour and then dropped.

An admin cannot lift an unsubscribe, including a suppression made by hand. The person can [sign up again](../../README.md#signing-up-again), but **Postmark keeps suppressing the address until it is reactivated there**, on [the stream it was suppressed on](https://postmarkapp.com/manual) only:

- **Unsubscribed on the broadcast stream:** the confirmation email, sent on `outbound`, should still arrive, and they can confirm. Newsletters stay refused until the address is reactivated on the broadcast stream; each refused one counts as failed in that send and is not tried again.
- **Suppressed on `outbound`:** the confirmation email does not arrive. The form answers as if it had, and the log says the service suppresses the recipient.

A retried or replayed report of the old unsubscribe also unsubscribes them again. To [lift a bounce or complaint](../../README.md#suppressed-addresses), also reactivate the address in Postmark, on each stream that lists it; Postmark does not let you reactivate a spam complaint yourself. Its documentation does not say whether a bounce or complaint on one stream also blocks the other.

 The password is sent with every report, so the site must be on https. Not tried with Postmark.

## Streams and terms

Postmark keeps [two kinds of sending apart](https://postmarkapp.com/support/article/how-to-create-and-send-through-message-streams): **transactional** streams for one-to-one email set off by something a person did, and **broadcast** streams for one-to-many email such as newsletters.

- The plugin's signup emails are transactional. The transport always sends them on the server's default transactional stream, `outbound`. There is no setting to change it.
- Messages marked as a newsletter ([test sends and approved round-ups](../../README.md#round-up-preview-test-and-send)) go to the broadcast stream named in the **Broadcast stream ID** setting, `broadcast` if empty. Signup email stays on `outbound`, which the setting cannot name.
- **Unresolved:** on a broadcast stream Postmark by default [adds its own unsubscribe link and headers](https://postmarkapp.com/support/article/1299-how-to-include-a-list-unsubscribe-header), which would replace this plugin's, so unsubscribes would not reach your list. Using the plugin's own needs Postmark's approval. Get it before newsletters go to subscribers; look at a test email to see which you got.

The [terms of service](https://postmarkapp.com/terms-of-service), as read in December 2026, require among other things that lists are opted in (none bought or rented), that you keep consent records and honour unsubscribes, a spam complaint rate under 0.1% and a bounce rate under 10%. Some subjects are not allowed, including gambling, pharmaceuticals and affiliate marketing, which matters if a newsletter carries sponsored content. Read the current terms yourself.

Postmark keeps the content of sent messages, which includes recipients and confirmation links, for [45 days by default](https://postmarkapp.com/developer/api/messages-api). Allow for that, and for where Postmark holds data, in your privacy notice.

## Errors

A missing or malformed token is caught before anything is stored or counted: the visitor is told signup is not available, the server log has `signup unavailable, check the email transport's settings` with `PostmarkSettingsInvalid (server API token)`, and signing up works as soon as it is fixed. A well-formed but wrong token is only found when sending.

For every other failure the visitor only sees that the email could not be sent, and the server log has `newsletter email failed` with one of the names below. Neither the names nor the error messages contain addresses, tokens or Postmark's own text. The thrown `PostmarkError` also has the HTTP `status` and Postmark's `errorCode`.

| Logged name | Meaning |
|-------------|---------|
| `PostmarkSettingsInvalid (server API token)` | The token is missing or malformed. Nothing was sent to Postmark. |
| `PostmarkUnauthorized` | Wrong token, or an account token instead of a server token. |
| `PostmarkSendValidation` | Postmark rejected the message. Check the From address is verified. |
| `PostmarkInactiveRecipient` | Postmark has suppressed the recipient on that stream, after a hard bounce, a spam complaint, an unsubscribe or by hand. A signup is answered as if the email had gone, and the log has `newsletter email not sent: the email service suppresses the recipient`. |
| `PostmarkAccountPending` | Account not yet approved: the recipient must be on the From address's domain. |
| `PostmarkAccountNotApproved` | The account is not approved to send. |
| `PostmarkSenderNotFound`, `PostmarkSenderNotConfirmed` | The From address has no confirmed sender signature or verified domain. |
| `PostmarkStreamNotFound`, `PostmarkStreamNotForSending` | Check the **Broadcast stream ID**. |
| `PostmarkIpNotAllowed` | The server's IP address is not allowed to send. |
| `PostmarkRateLimited` | Sending too fast. |
| `PostmarkError<code>` | Another [API error code](https://postmarkapp.com/developer/api/overview). |
| `PostmarkHttp<status>` | An HTTP error without an error code. |
| `PostmarkUnreachable (...)` | No answer: the network or Postmark failed, or the request was stopped before leaving the site, by EmDash's address checks or the runtime. The brackets hold the kind of the underlying error. |
| `TimeoutError` | No answer within the plugin's 10 seconds. |

Nothing is retried automatically: after a timeout Postmark may already have accepted the message. The visitor can try again after a minute, but failed attempts count towards the plugin's `emailsPerAddressPerDay` (3 by default).

## Behaviour

- Every message turns open and link tracking off, whatever the server's own settings say, so the confirmation link is not rewritten.
- Extra headers, such as `List-Unsubscribe`, are passed on.
- The only host called is `api.postmarkapp.com`, with `fetch` and no dependencies.

## What is untested

No real Postmark call has been made. Tests use a fake `fetch`, and the request and errors follow Postmark's documentation as read in December 2026. In particular, not tried:

- that Postmark accepts the request, and a sender name outside ASCII;
- the exact error responses, so an error may be logged under a more general name than the table says;
- running on Cloudflare Workers, and EmDash's own HTTP access carrying the request;
- delivery: DKIM, SPF, DMARC and spam filtering.

## Licence

MIT

# @cultpodcasts/emdash-newsletter-resend

Resend email transport for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It sends the plugin's signup emails, one [`POST /emails`](https://resend.com/docs/api-reference/emails/send-email) request each.

**In development. It has never been run against Resend** ([what that leaves untested](#what-is-untested)). It does not send newsletters, not even [test sends](../../README.md#round-up-preview-test-and-send), but it [handles bounces and complaints](#bounces-and-complaints) from its signup email.

## Use

Install it beside the core package ([how](https://github.com/cultpodcasts/emdash-newsletter#install)), then pass it to the plugin in your site's plugin module:

```ts
// src/newsletter.ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { resendTransport } from "@cultpodcasts/emdash-newsletter-resend";

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { transports: [resendTransport()] });
```

The rest of the setup is the plugin's, including `EMDASH_ENCRYPTION_KEY`.

## Settings

In the admin, open **Plugins**, then the newsletter plugin's settings. The From address and name are the plugin's own settings.

| Setting | Needed | |
|---------|--------|-|
| Resend: API key | Yes | From the **API Keys** page. A `secret` setting: EmDash stores it encrypted. Enter it only here. |
| Resend: Webhook signing secret | For bounce reports | Of its [webhook](#bounces-and-complaints). A `secret` setting. |

## Set up Resend

1. Create an account.
2. [Add and verify your sending domain](https://resend.com/docs/dashboard/domains/introduction), and use a From address on it. Without one, Resend's test domain only sends to your own account's address.
3. **Leave click and open tracking off for that domain** (they are [off by default](https://resend.com/docs/dashboard/domains/tracking)). The transport cannot turn them off per message, and click tracking would rewrite confirmation and unsubscribe links, passing their tokens through Resend's tracking server.
4. [Create an API key](https://resend.com/docs/create-an-api-key) with **Sending access**, restricted to that domain, and put it in the setting above.

## Bounces and complaints

1. In Resend, under **Webhooks**, add `https://your-site/_emdash/api/plugins/emdash-newsletter/email-events?transport=resend` for `email.bounced`, `email.complained` and `email.suppressed`.
2. Put the webhook's signing secret (`whsec_...`) in the **Webhook signing secret** setting.

A report the site could not handle is [retried](https://resend.com/docs/webhooks/retries-and-replays) for about a day; after that, replay it from Resend's dashboard. To [lift a bounce or complaint](../../README.md#suppressed-addresses), also remove the address from Resend's suppression list.

Permanent bounces, suppressions and complaints suppress the address. A request must be signed with that secret and be at most 5 minutes old or ahead, so keep the server's clock right. Not tried with Resend.

## Terms and limits

As read in December 2026. Read the current terms yourself.

- The [acceptable use policy](https://resend.com/legal/acceptable-use) allows mail only to people who explicitly opted in (no bought or rented lists). For bulk mail it requires an easy way to unsubscribe, honoured within 7 days, a valid postal address and company name, and a statement of why the person is being written to. **While the plugin's "Meet CASL" setting is on (the default), its signup emails name the sender with the postal address and contact from its settings; switched off, they leave these out. Check that the name is your company's.**
- A bounce rate under 4% and a complaint rate under 0.08%, or the account may be paused or closed.
- Some content is banned, including gambling, pharmaceuticals and supplements, and multi-level marketing, which matters if a newsletter carries sponsored content.
- The plugin's signup emails are transactional. So this transport does not offer to send newsletters: Resend's [guidance](https://resend.com/docs/knowledge-base/what-sending-feature-to-use) calls a newsletter marketing mail and points it at Broadcasts, which send to contacts held by Resend. This transport does not use Broadcasts, so that has to be settled first.
- Free accounts send at most 100 emails a day and 3,000 a month, and every account starts limited to 10 requests a second.
- Resend keeps email content and logs, which include recipients and confirmation links, for [30 days](https://resend.com/docs/knowledge-base/account-quotas-and-limits), and says its [primary processing is in the United States](https://resend.com/legal/dpa). Allow for that in your privacy notice.

## Errors

A missing or malformed key is caught before anything is stored or counted: the visitor is told signup is not available, the server log has `signup unavailable, check the email transport's settings` with `ResendSettingsInvalid (API key)`, and signing up works as soon as it is fixed. A well-formed but wrong key is only found when sending.

For every other failure the visitor only sees that the email could not be sent, and the server log has `newsletter email failed` with one of the names below. Neither the names nor the error messages contain addresses, keys or Resend's own text. The thrown `ResendError` also has the HTTP `status` and Resend's `errorType`.

| Logged name | Meaning |
|-------------|---------|
| `ResendSettingsInvalid (API key)` | The key is missing or malformed. Nothing was sent to Resend. |
| `ResendInvalidApiKey`, `ResendMissingApiKey`, `ResendRestrictedApiKey`, `ResendSuspendedApiKey`, `ResendInvalidPermission` | The key is wrong, inactive, suspended or may not send. |
| `ResendSenderNotAllowed` | Refused with 403: usually the From domain is not verified, or the test domain was used for someone else's address. |
| `ResendInvalidFromAddress` | Check the From address. |
| `ResendValidationError`, `ResendInvalidParameter`, `ResendMissingRequiredField` | Resend rejected the request. It also answers `ResendValidationError` for some invalid keys. |
| `ResendSecurityError` | Resend refused the request. |
| `ResendRateLimited` | Sending too fast. |
| `ResendDailyQuotaExceeded`, `ResendMonthlyQuotaExceeded` | The account's quota is used up. |
| `ResendApplicationError`, `ResendInternalError`, `ResendServiceUnavailable` | A fault at Resend. |
| `ResendHttp<status>` | An HTTP error without a known error type. |
| `ResendUnreachable (...)` | No answer: the network or Resend failed, or the request was stopped before leaving the site, by EmDash's address checks or the runtime. The brackets hold the kind of the underlying error. |
| `TimeoutError` | No answer within the plugin's 10 seconds. |

Nothing is retried automatically: after a timeout Resend may already have accepted the message. The visitor can try again after a minute, but failed attempts count towards the plugin's `emailsPerAddressPerDay` (3 by default).

## Behaviour

- Extra headers, such as `List-Unsubscribe`, are passed on.
- A success means Resend accepted the message, not that it arrived. Resend [does not deliver to addresses on its suppression list](https://resend.com/docs/dashboard/emails/email-suppressions) (after a hard bounce, a complaint or by hand).
- No idempotency key is sent.
- The only host called is `api.resend.com`, with `fetch` and no dependencies.

## What is untested

No real Resend call has been made. Tests use a fake `fetch`, and the request and errors follow Resend's documentation and Node SDK as read in December 2026. In particular, not tried:

- that Resend accepts the request, and a quoted sender name, or one outside ASCII;
- the exact error responses, so an error may be logged under a more general name than the table says;
- running on Cloudflare Workers, and EmDash's own HTTP access carrying the request, including the `User-Agent` header;
- delivery: DKIM, SPF, DMARC and spam filtering.

## Licence

MIT

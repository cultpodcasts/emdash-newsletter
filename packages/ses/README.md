# @cultpodcasts/emdash-newsletter-ses

Amazon SES email transport for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It sends the plugin's signup emails, one [SES API v2 `SendEmail`](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html) request each.

**In development. It has never been run against AWS** ([what that leaves untested](#what-is-untested)). It does not handle bounces and complaints, and the plugin does not send newsletters to subscribers yet, only [tests of them](../../README.md#round-up-preview-and-test-send).

## Use

Install it beside the core package ([how](https://github.com/cultpodcasts/emdash-newsletter#install)), then pass it to the plugin in your site's plugin module:

```ts
// src/newsletter.ts
import { createNewsletterPlugin, type NewsletterOptions } from "@cultpodcasts/emdash-newsletter";
import { sesTransport } from "@cultpodcasts/emdash-newsletter-ses";

export const createPlugin = (options: NewsletterOptions) =>
  createNewsletterPlugin(options, { transports: [sesTransport()] });
```

The rest of the setup is the plugin's, including `EMDASH_ENCRYPTION_KEY`.

## Settings

In the admin, open **Plugins**, then the newsletter plugin's settings. The From address and name are the plugin's own settings.

| Setting | Needed | |
|---------|--------|-|
| Amazon SES: Region | Yes | The region of your verified identity. |
| Amazon SES: Access key id | Yes | Of the IAM user below. |
| Amazon SES: Secret access key | Yes | A `secret` setting: EmDash stores it encrypted. Enter it only here. |
| Amazon SES: Configuration set | No | The name of a configuration set in the same region. |

Keys are long-term IAM access keys. Temporary credentials, which need a session token, are not supported.

## Set up SES (sandbox)

A new SES account is in the [sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html), separately in each region. It sends only **to** verified addresses or domains (and SES's mailbox simulator), at most 200 messages a day and 1 a second. That is enough for testing signup.

All of this is in one region:

1. In the SES console, create an identity for your sending **domain** with Easy DKIM, and add the three CNAME records it shows to the domain's DNS. Wait until it shows as verified.
2. Create an identity for **each test recipient** (an email address) and follow the link AWS emails to it.
3. Create the IAM user and policy below, and an access key for the user.
4. Enter the settings above. Use a From address on the verified domain.

To send to anyone, [request production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html). Do not do that for a real audience until the plugin can send newsletters to subscribers and handles bounces and complaints.

## IAM policy

The transport calls one action, `ses:SendEmail`. Attach this to an IAM user used for nothing else. Replace `REGION`, `ACCOUNT_ID`, `example.com` and the From address:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": "arn:aws:ses:REGION:ACCOUNT_ID:identity/example.com",
      "Condition": { "StringEquals": { "ses:FromAddress": "news@example.com" } }
    }
  ]
}
```

**If you use a configuration set**, or your identity has a default one, add it to `Resource`, making it a list:

```json
"Resource": [
  "arn:aws:ses:REGION:ACCOUNT_ID:identity/example.com",
  "arn:aws:ses:REGION:ACCOUNT_ID:configuration-set/NAME"
]
```

**In the sandbox**, SES may also check the permission against each **recipient's** verified identity, and refuse with `AccessDeniedException`. This is widely reported but we have not found it in AWS's documentation, nor tried it. If it happens, add each test recipient's identity to `Resource`, and remove them after testing:

```json
"arn:aws:ses:REGION:ACCOUNT_ID:identity/tester@example.org"
```

The `ses:FromAddress` condition still limits the sender.

## Errors

Missing or malformed settings are caught before anything is stored or counted: the visitor is told signup is not available, the server log has `signup unavailable, check the email transport's settings` with `SesSettingsInvalid (...)`, and signing up works as soon as the settings are fixed.

For every other failure the visitor only sees that the email could not be sent, and the server log has `newsletter email failed` with one of the names below. Neither the names nor the error messages contain addresses, keys or AWS's own text.

| Logged name | Meaning |
|-------------|---------|
| `SesSettingsInvalid (...)` | The listed settings are missing or malformed. Nothing was sent to AWS. |
| `SesRecipientNotVerified` | Sandbox: verify the recipient in this region. |
| `SesSenderNotVerified` | The From address or domain is not verified in this region. |
| `SesAddressNotVerified` | SES named an unverified identity that could not be matched to either. |
| `SesAccessDeniedForRecipient` | The policy does not cover the recipient's identity (see above). |
| `SesAccessDeniedException` | The policy does not cover the identity, configuration set or From address. |
| `SesInvalidSignatureException`, `SesUnrecognizedClientException` | Wrong secret key or access key id, or the server's clock is off. |
| `SesDailyQuotaExceeded`, `SesSendRateExceeded` | Sending quota. |
| `SesSendingPausedException`, `SesAccountSuspendedException` | AWS has stopped the account's sending. |
| `SesUnreachable (...)` | No answer: the network or SES failed, or the request was stopped before leaving the site, by EmDash's address checks or the runtime. The brackets hold the kind of the underlying error. |
| `TimeoutError` | No answer within the plugin's 10 seconds. |
| Other `Ses...` | The error type SES returned, or `SesHttp<status>`. |

Nothing is retried automatically: after a timeout SES may already have accepted the message. The visitor can try again after a minute, but failed attempts count towards the plugin's `emailsPerAddressPerDay` (3 by default). Once an address has used them up, it is refused for up to 24 hours with no log line, even if the cause has been fixed; a different test address still works.

## Behaviour

- Open and click tracking are turned off on every message, so the confirmation link is not rewritten.
- The plugin declares `email.<region>.amazonaws.com` for every region in the settings list as hosts it may call, because the region is chosen at run time. FIPS, dual-stack and China endpoints are not supported.
- Requests are signed with [aws4fetch](https://github.com/mhart/aws4fetch), a small library with no dependencies that uses only `fetch` and Web Crypto, so the same code runs on Cloudflare Workers and Node. The AWS SDK would add a much larger dependency tree for this one call, and its own HTTP handling in place of the one EmDash gives plugins.

## What is untested

No real AWS call has been made. Tests use a fake `fetch`, and the request, errors and IAM policy follow AWS's documentation as read in December 2026. In particular, not tried:

- that SES accepts the request, including its signature and the tracking override;
- the IAM policies, and the sandbox recipient check;
- the exact error responses, so an error may be logged under a more general name than the table says;
- running on Cloudflare Workers, and EmDash's own HTTP access carrying the request;
- delivery: DKIM, SPF, DMARC and spam filtering.

## Licence

MIT

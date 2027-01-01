# Setting up Postmark

Read the [setup overview](README.md) first, and the [transport's README](../../packages/postmark/README.md), which has the terms, the account approval and an **unresolved point about Postmark's own unsubscribe link on newsletters**.

**Not run against Postmark.** See [what could not be checked](#what-could-not-be-checked).

There are two ways: the web console, and Postmark's API with `curl`. No Terraform provider from Postmark or ActiveCampaign was found in the Terraform Registry, so there is no Terraform way here (community providers were not assessed). DNS records can be in Terraform, as in the [SES guide](amazon-ses.md#terraform), with the names and values Postmark gives you.

Postmark has two tokens. The **Account API token** (account's API Tokens page) manages domains. The **Server API token** (the server's **API Tokens** tab) sends and manages webhooks, and is the only one the plugin needs. Keep the account token out of the site.

The commands in this guide are for bash or zsh (on Windows, Git Bash or WSL): `read -rs` and the quoting do not work in PowerShell. Read tokens into the shell so that they stay out of its history:

```sh
read -rs POSTMARK_ACCOUNT_TOKEN   # paste, press Enter
read -rs POSTMARK_SERVER_TOKEN
```

The tokens, and the webhook password below, are still given to `curl` as arguments, so others on the same machine may see them in the process list while a command runs. Use a machine only you use.

## 1. Server and streams

A new server has a transactional stream, `outbound`, which the plugin uses for signup email. Newsletters go to a **broadcast** stream, `broadcast` unless you set another. Check the stream's ID in the server; if there is none, open the server, **Create Message Stream**, type **Broadcast**.

## 2. Sending domain and DNS

### Console

1. On **Sender Signatures**, add your domain.
2. Open its **DNS Settings**. Add the DKIM **TXT** record shown, and the custom Return-Path **CNAME**, which points to `pm.mtasv.net`, at your DNS host (at Cloudflare, the CNAME **DNS only**).
3. Wait, or press **Verify**, until both show as verified.
4. Add a DMARC record (`_dmarc`, TXT, `v=DMARC1; p=none;`) if the domain has none.

### API

```sh
curl "https://api.postmarkapp.com/domains" -X POST \
  -H "Accept: application/json" -H "Content-Type: application/json" \
  -H "X-Postmark-Account-Token: $POSTMARK_ACCOUNT_TOKEN" \
  -d '{ "Name": "example.com", "ReturnPathDomain": "pm-bounces.example.com" }'
```

The answer has the domain's `ID` and the records: `DKIMPendingHost` and `DKIMPendingTextValue` (TXT), and `ReturnPathDomain` with `ReturnPathDomainCNAMEValue` (CNAME). Add them, then:

```sh
curl "https://api.postmarkapp.com/domains/DOMAIN_ID/verifyDkim" -X PUT \
  -H "Accept: application/json" -H "X-Postmark-Account-Token: $POSTMARK_ACCOUNT_TOKEN"
curl "https://api.postmarkapp.com/domains/DOMAIN_ID/verifyReturnPath" -X PUT \
  -H "Accept: application/json" -H "X-Postmark-Account-Token: $POSTMARK_ACCOUNT_TOKEN"
```

## 3. Plugin settings

Copy the server's API token from its **API Tokens** tab (console only), and make a webhook password of at least 20 letters and digits, for example with `openssl rand -hex 24`. [In the admin](README.md#plugin-settings):

| Setting | Value |
|---------|-------|
| From address | on the verified domain |
| Postmark: Server API token | the server's token |
| Postmark: Broadcast stream ID | empty for `broadcast` |
| Postmark: Webhook password | the password you made |

Save before adding the webhooks, so that the site accepts Postmark's checks.

## 4. Bounce and complaint reports

**One webhook for each stream**, `outbound` and the broadcast stream, for **Bounce**, **Spam complaint** and **Subscription change**. The site must be on https.

### Console

Select the server, then the message stream, **Webhooks**, **Add webhook**. As the URL:

```
https://newsletter:PASSWORD@example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=postmark
```

Tick the three events, test it and save. Repeat for the other stream.

### API

```sh
read -rs WEBHOOK_PASSWORD
curl "https://api.postmarkapp.com/webhooks" -X POST \
  -H "Accept: application/json" -H "Content-Type: application/json" \
  -H "X-Postmark-Server-Token: $POSTMARK_SERVER_TOKEN" \
  -d '{
    "Url": "https://example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=postmark",
    "MessageStream": "outbound",
    "HttpAuth": { "Username": "newsletter", "Password": "'"$WEBHOOK_PASSWORD"'" },
    "Triggers": {
      "Bounce": { "Enabled": true },
      "SpamComplaint": { "Enabled": true },
      "SubscriptionChange": { "Enabled": true }
    }
  }'
```

Repeat with `"MessageStream": "broadcast"` (your broadcast stream's ID).

A report the site cannot take is [retried for a limited time and then dropped](../../README.md#bounces-and-complaints), and a wrong password (`403`) is not retried: check the webhook's activity after setting it up.

## 5. Suppressions

Postmark keeps its own list for each stream; there is nothing to switch on. To lift an address, **reactivate** it on the stream's **Suppressions** tab, and lift it on the plugin's [Suppressions page](../../README.md#suppressed-addresses). Postmark does not let you reactivate a spam complaint yourself: ask Postmark, and only if the person asks you.

## 6. Test a bounce

Postmark's [black hole domain](https://postmarkapp.com/developer/user-guide/sandbox-mode/generate-fake-bounces) makes fake bounces that call your webhooks without affecting your bounce rate. They count towards your monthly sending.

1. Set the plugin's **Test address** to `hardbounce@bounce-testing.postmarkapp.com`.
2. **Plugins**, **Round-up**: **Preview**, then **Send test email**. It goes on the broadcast stream, so this tests that stream's webhook.
3. The site's log should show `newsletter address suppressed`, and **Suppressions** should say the address bounced.
4. Put your **Test address** back.

Postmark also adds that address to the stream's suppression list, so reactivate it there to test again.

**A spam complaint cannot be faked this way.** Postmark's fake bounces do not support `SpamComplaint`, and `spamnotification@` is a different type, which the plugin ignores.

## What could not be checked

Nothing was run against Postmark. In particular:

- the console's exact wording for adding a domain and copying tokens;
- whether an account not yet approved may send to the black hole domain;
- that Postmark's check of a new webhook succeeds against this plugin;
- signup email on the `outbound` webhook: there is no test address for it here beyond sending a real signup.

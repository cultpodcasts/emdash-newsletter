# Setting up Resend

Read the [setup overview](README.md) first, and the [transport's README](../../packages/resend/README.md). **This transport sends signup email only: it cannot send newsletters, not even tests.**

**Not run against Resend.** See [what could not be checked](#what-could-not-be-checked).

There are three ways: the web dashboard, Resend's [CLI](https://resend.com/docs/cli) and its API with `curl`. No Terraform provider from Resend was found in the Terraform Registry, so there is no Terraform way here (community providers were not assessed). DNS records can be in Terraform, as in the [SES guide](amazon-ses.md#terraform), with the names and values Resend gives you.

The CLI and `curl` need an API key with **full access** for setting up. Keep it out of the site: the plugin gets its own key with sending access only. For the commands:

```sh
read -rs RESEND_API_KEY && export RESEND_API_KEY
```

## 1. Sending domain and DNS

- **Dashboard:** **Domains**, **Add Domain**, enter the domain and choose a region. Add the records shown at your DNS host, copying them exactly (at Cloudflare, any CNAME **DNS only**), and wait until the domain is verified.
- **CLI:**

  ```sh
  resend domains create --name example.com --region us-east-1
  resend domains get DOMAIN_ID      # the records to add
  resend domains verify DOMAIN_ID
  ```

- **API:**

  ```sh
  curl -X POST 'https://api.resend.com/domains' \
    -H "Authorization: Bearer $RESEND_API_KEY" -H 'Content-Type: application/json' \
    -d '{ "name": "example.com" }'
  curl -X POST 'https://api.resend.com/domains/DOMAIN_ID/verify' \
    -H "Authorization: Bearer $RESEND_API_KEY" -H 'Content-Type: application/json'
  ```

Add a DMARC record (`_dmarc`, TXT, `v=DMARC1; p=none;`) if the domain has none. **Leave click and open tracking off** for the domain: it is off unless you turn it on.

## 2. The plugin's API key

Sending access, restricted to the domain.

- **Dashboard:** **API Keys**, **Create API Key**, a name, permission **Sending access**, then the domain.
- **CLI:** `resend api-keys create --name newsletter --permission sending_access --domain-id DOMAIN_ID`
- **API:**

  ```sh
  curl -X POST 'https://api.resend.com/api-keys' \
    -H "Authorization: Bearer $RESEND_API_KEY" -H 'Content-Type: application/json' \
    -d '{ "name": "newsletter", "permission": "sending_access", "domain_id": "DOMAIN_ID" }'
  ```

The command line ways print the new key: run them where output is not logged or shared.

## 3. Bounce and complaint reports

Add a webhook to `https://example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=resend` for `email.bounced`, `email.complained` and `email.suppressed`.

- **Dashboard:** **Webhooks**, **Add Webhook**, the URL and the three events. The signing secret (`whsec_...`) is on the webhook's details page.
- **CLI:**

  ```sh
  resend webhooks create \
    --endpoint "https://example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=resend" \
    --events email.bounced email.complained email.suppressed
  ```

- **API:**

  ```sh
  curl -X POST 'https://api.resend.com/webhooks' \
    -H "Authorization: Bearer $RESEND_API_KEY" -H 'Content-Type: application/json' \
    -d '{
      "endpoint": "https://example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=resend",
      "events": ["email.bounced", "email.complained", "email.suppressed"]
    }'
  ```

The CLI and API answers include the `signing_secret`. A report the site cannot take is retried, then can be replayed from the dashboard.

## 4. Plugin settings

[In the admin](README.md#plugin-settings):

| Setting | Value |
|---------|-------|
| From address | on the verified domain |
| Resend: API key | the key from step 2 |
| Resend: Webhook signing secret | from step 3 |

## 5. Suppressions

Resend keeps its own suppression list; there is nothing to switch on. To lift an address, remove it on the dashboard's [Suppressions page](https://resend.com/emails/suppressions) **and** on the plugin's [Suppressions page](../../README.md#suppressed-addresses). Lift a complaint only if the person asks.

## 6. Test

Resend has [test addresses](https://resend.com/docs/dashboard/emails/send-test-emails). They count towards your sending quota. As the transport sends no test newsletters, sign them up on your site's form:

1. Sign up `bounced@resend.dev`. The confirmation email bounces.
2. The site's log should show `newsletter address suppressed`, and **Plugins**, **Suppressions** should say it bounced.
3. Repeat with `complained@resend.dev`.

Labels such as `bounced+two@resend.dev` give a fresh address for another try. This needs the signup form and its settings to be complete.

## What could not be checked

Nothing was run against Resend. In particular:

- the dashboard's exact wording for verifying a domain;
- that the test addresses produce the events this plugin suppresses on (a bounce must be reported as `Permanent`);
- that the CLI's options are as shown in the version you install.

# Setup guides

How to set up sending and bounce reports by web console, command line or Terraform. Pick one way for each step; they can be mixed, but do not manage one thing with both Terraform and a console, or the next `terraform apply` can undo the console change.

- [Amazon SES](amazon-ses.md)
- [Postmark](postmark.md)
- [Resend](resend.md)

**Nothing in these guides has been run against a real account.** They follow each service's documentation as read on 1 January 2027, and each guide ends with what could not be checked. Consoles change: where a label differs from what is written here, trust the console and the service's documentation.

All names are examples: replace `example.com`, `news@example.com`, `https://example.com` (your site), `123456789012` (your AWS account id) and `us-east-1` (your region). Never commit keys, tokens or passwords.

## What can be done where

| Step | Web console or admin | Command line | Terraform |
|------|----------------------|--------------|-----------|
| Sending domain and DNS | Yes | Yes | Yes (SES); no provider found for Postmark or Resend |
| Sending key or token | Yes | SES, Resend | **No**, see below |
| [Plugin settings](#plugin-settings) | Yes | **No** | **No** |
| [Encryption key](#the-encryption-key) | Yes (Cloudflare) | Yes | **No**, see below |
| Bounce and complaint reports | Yes | Yes | Yes (SES) |
| Testing | Yes | Partly | No: a test is an action, not a resource |

Terraform is never needed. **Keys and secrets are kept out of Terraform** because Terraform writes them to its state file: `aws_iam_access_key`, for one, [stores the secret access key in state](https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/iam_access_key) (or, with a PGP key, an encrypted copy). Make them by console or command line and enter them only where they are used.

## Order

1. Install the plugin and pass it your transport ([main README](../../README.md#install)).
2. Set the [encryption key](#the-encryption-key).
3. Verify the sending domain and make the sending key (your service's guide).
4. Fill in the [plugin settings](#plugin-settings).
5. Set up bounce and complaint reports (your service's guide), then test them.
6. Only then invite real subscribers, and set up the [scheduled purge](../../README.md#scheduled-purge) and a [limit per visitor](../../README.md#limiting-abuse).

The site must be on public https for bounce reports to reach it.

## The encryption key

Make one, once:

```sh
npx emdash secrets generate
```

Put it in `EMDASH_ENCRYPTION_KEY` as a secret of the site, and keep a copy somewhere safe: without it the addresses and secret settings cannot be read.

- **Node:** an environment variable, set however your host sets secrets.
- **Cloudflare, dashboard:** **Workers & Pages**, your Worker, **Settings**, then under **Variables and Secrets** choose **Add**, type **Secret**, name `EMDASH_ENCRYPTION_KEY`, and **Deploy** ([documentation](https://developers.cloudflare.com/workers/configuration/secrets/)).
- **Cloudflare, command line:** `npx wrangler secret put EMDASH_ENCRYPTION_KEY`, which asks for the value and deploys a new version of the Worker at once.
- **Terraform:** not recommended, as the key would be in state.

If the site already has a key, keep it: see [changing the key](../../README.md#changing-the-key).

## Plugin settings

These are entered in the site's admin: **Plugins**, then the newsletter plugin's settings (`https://example.com/_emdash/admin/plugins-manager/emdash-newsletter/settings`). The plugin has no command line or Terraform way to set them. They are kept in the site's database, with `secret` fields encrypted by EmDash.

What each general setting does is in the [main README](../../README.md#6-fill-in-the-settings). The fields of each service are in its guide. What a test of bounce reports needs differs:

- **SES and Postmark** (a test send from the Round-up page): **From address**, **Test address**, the service's fields and a published post.
- **Resend** (a real signup, as it sends no newsletters): **From address**, the service's fields, a [signup form](../../README.md#7-add-a-signup-form) and, with **Meet CASL** on as it is by default, **Postal address**, **Contact email or web address** and a sender name (**From name**, or the site's name).

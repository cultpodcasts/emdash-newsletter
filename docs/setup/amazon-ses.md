# Setting up Amazon SES

Read the [setup overview](README.md) first: it covers the plugin settings, the encryption key and what is not done with Terraform. What the transport does with these is in its [README](../../packages/ses/README.md).

**Not run against AWS.** See [what could not be checked](#what-could-not-be-checked).

- [Before you start](#before-you-start)
- [1. Sending identity and DNS](#1-sending-identity-and-dns)
- [2. IAM user and access key](#2-iam-user-and-access-key)
- [3. Plugin settings](#3-plugin-settings)
- [4. Bounce and complaint reports](#4-bounce-and-complaint-reports)
- [5. SES's suppression list](#5-sess-suppression-list)
- [6. Test with the mailbox simulator](#6-test-with-the-mailbox-simulator)
- [7. Leave the sandbox](#7-leave-the-sandbox)

## Before you start

Use **one region** for the identity and the topic. Everything in SES is per region, the sandbox included.

Command line examples are for a POSIX shell with [AWS CLI v2](https://docs.aws.amazon.com/cli/), signed in as someone who may manage SES, IAM, SNS and SQS (not as the plugin's user). In PowerShell, replace a trailing `\` with a backtick.

```sh
export AWS_REGION=us-east-1
aws sts get-caller-identity --query Account --output text   # your account id
```

Terraform examples use the [`hashicorp/aws`](https://registry.terraform.io/providers/hashicorp/aws/latest/docs) provider, and [`cloudflare/cloudflare`](https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs) version 5 where the DNS is at Cloudflare. Put the blocks in one folder, starting with:

```hcl
terraform {
  required_providers {
    aws        = { source = "hashicorp/aws" }
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
  }
}

variable "region" { default = "us-east-1" }
variable "domain" { default = "example.com" }
variable "from_address" { default = "news@example.com" }
variable "site_url" { default = "https://example.com" }
variable "zone_id" { description = "Cloudflare zone id of the domain" }

provider "aws" { region = var.region }
provider "cloudflare" {} # reads CLOUDFLARE_API_TOKEN

data "aws_caller_identity" "current" {}

# The identity's ARN, built from the domain, so the later blocks work however the identity was made.
locals {
  identity_arn = "arn:aws:ses:${var.region}:${data.aws_caller_identity.current.account_id}:identity/${var.domain}"
}
```

Sections 2, 4 and 5 do not need section 1 to have been done with Terraform: if you made the identity by console or CLI, leave out section 1's blocks and keep these.

With DNS elsewhere, leave out the `cloudflare` provider, `zone_id` and the `cloudflare_dns_record` blocks, and add the records with your DNS host.

## 1. Sending identity and DNS

A **domain** identity with Easy DKIM, and three CNAME records. A custom MAIL FROM domain (an MX and a TXT record) and DMARC are optional but recommended.

If the domain already has a DMARC record, keep it: there must be only one. The MAIL FROM domain must be a subdomain used for nothing else, as its MX record is taken by SES.

### Console

1. [SES console](https://console.aws.amazon.com/ses/), in your region: under **Configuration**, **Identities**, then **Create identity**.
2. Choose **Domain** and enter `example.com`. To set MAIL FROM now, select **Use a custom MAIL FROM domain** and enter `bounce.example.com`.
3. Under **Advanced DKIM settings** choose **Easy DKIM**, and **Create identity**.
4. On the identity's **Authentication** tab, open **Publish DNS records** and add each record shown (three CNAMEs, and the MX and TXT of MAIL FROM) at your DNS host. With Route 53 SES can publish them for you.
5. Add a TXT record `_dmarc.example.com` with `v=DMARC1; p=none;` (see [DMARC with SES](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)).
6. Wait until the identity shows as verified.

At **Cloudflare**: **DNS Records**, **Add record**. The CNAMEs must be **DNS only**, not proxied. Enter the MX priority `10` in its own field.

### AWS CLI

```sh
aws sesv2 create-email-identity --email-identity example.com
aws sesv2 get-email-identity --email-identity example.com \
  --query "DkimAttributes.[SigningHostedZone,Tokens]"
```

Add one CNAME for **each** of the three tokens: name `TOKEN._domainkey.example.com`, value `TOKEN.SIGNING_HOSTED_ZONE`. The zone differs between regions, so use the one returned.

```sh
aws sesv2 put-email-identity-mail-from-attributes --email-identity example.com \
  --mail-from-domain bounce.example.com --behavior-on-mx-failure USE_DEFAULT_VALUE
```

| Name | Type | Value |
|------|------|-------|
| `bounce.example.com` | MX | `feedback-smtp.us-east-1.amazonses.com`, priority 10 |
| `bounce.example.com` | TXT | `"v=spf1 include:amazonses.com ~all"` |
| `_dmarc.example.com` | TXT | `"v=DMARC1; p=none;"` |

The AWS CLI does not manage DNS outside Route 53. Add the records at your DNS host. To check: `aws sesv2 get-email-identity --email-identity example.com --query "[VerificationStatus,DkimAttributes.Status]"`.

### Terraform

This takes **two applies**. The provider's documentation lists no attribute for the signing hosted zone, which differs between regions, so there is no default: the first apply makes the identity and no DKIM records; then look the zone up with the `get-email-identity` command above (or in the console's records), set `dkim_zone` to it in `terraform.tfvars` (or a file named `*.auto.tfvars`) in the same folder and apply again. Terraform loads only those by itself: a value given with `-var` or in another `.tfvars` file is gone at the next plain apply, which then removes the DKIM records. Until it is set, Terraform warns, and the identity cannot verify.

```hcl
variable "dkim_zone" {
  description = "SigningHostedZone of the identity. Unset on the first apply."
  type        = string
  default     = null
}

check "dkim_zone_set" {
  assert {
    condition     = var.dkim_zone != null
    error_message = "No DKIM records yet: set dkim_zone to the identity's SigningHostedZone and apply again."
  }
}

resource "aws_sesv2_email_identity" "sending" {
  email_identity = var.domain
}

resource "cloudflare_dns_record" "dkim" {
  count   = var.dkim_zone == null ? 0 : 3
  zone_id = var.zone_id
  name    = "${aws_sesv2_email_identity.sending.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.domain}"
  type    = "CNAME"
  content = "${aws_sesv2_email_identity.sending.dkim_signing_attributes[0].tokens[count.index]}.${var.dkim_zone}"
  ttl     = 1
  proxied = false
}

resource "aws_sesv2_email_identity_mail_from_attributes" "sending" {
  email_identity         = aws_sesv2_email_identity.sending.email_identity
  mail_from_domain       = "bounce.${var.domain}"
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "cloudflare_dns_record" "mail_from_mx" {
  zone_id  = var.zone_id
  name     = "bounce.${var.domain}"
  type     = "MX"
  content  = "feedback-smtp.${var.region}.amazonses.com"
  priority = 10
  ttl      = 1
}

resource "cloudflare_dns_record" "mail_from_spf" {
  zone_id = var.zone_id
  name    = "bounce.${var.domain}"
  type    = "TXT"
  content = "\"v=spf1 include:amazonses.com ~all\""
  ttl     = 1
}

# Leave out if the domain already has a DMARC record.
resource "cloudflare_dns_record" "dmarc" {
  zone_id = var.zone_id
  name    = "_dmarc.${var.domain}"
  type    = "TXT"
  content = "\"v=DMARC1; p=none;\""
  ttl     = 1
}
```

### Test recipients (sandbox only)

A new account is in the [sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html): it sends only to verified addresses and domains and to the mailbox simulator. To receive a signup email yourself, verify your own address: **Identities**, **Create identity**, **Email address**, or `aws sesv2 create-email-identity --email-identity you@example.org`, then follow the link AWS sends (it lasts 24 hours).

## 2. IAM user and access key

A user used for nothing else, allowed one action. The policy, saved as `ses-send.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": "arn:aws:ses:us-east-1:123456789012:identity/example.com",
      "Condition": { "StringEquals": { "ses:FromAddress": "news@example.com" } }
    }
  ]
}
```

With a configuration set, or in the sandbox, `Resource` may need more: see [IAM policy](../../packages/ses/README.md#iam-policy).

### Console

1. [IAM console](https://console.aws.amazon.com/iam/): **Policies**, **Create policy**, choose **JSON**, paste the policy, **Next**, name it `newsletter-ses-send`, **Create policy**.
2. **Users**, **Create user**, name `newsletter-ses`, without console access. Attach the policy to the user directly.
3. **Access key** (below).

### AWS CLI

```sh
aws iam create-user --user-name newsletter-ses
aws iam create-policy --policy-name newsletter-ses-send --policy-document file://ses-send.json
aws iam attach-user-policy --user-name newsletter-ses \
  --policy-arn arn:aws:iam::123456789012:policy/newsletter-ses-send
```

### Terraform

```hcl
resource "aws_iam_user" "newsletter" {
  name = "newsletter-ses"
}

resource "aws_iam_user_policy" "newsletter_send" {
  name = "newsletter-ses-send"
  user = aws_iam_user.newsletter.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "ses:SendEmail"
      Resource  = local.identity_arn
      Condition = { StringEquals = { "ses:FromAddress" = var.from_address } }
    }]
  })
}
```

### Access key: console or CLI only

There is deliberately **no Terraform resource** for it here: `aws_iam_access_key` would put the secret in state.

- **Console:** **Users**, the user, **Security credentials** tab, **Access keys**, **Create access key**, use case **Other**.
- **CLI:** `aws iam create-access-key --user-name newsletter-ses`. This prints the secret to the terminal: run it where that is not logged or shared.

The secret is shown only once. Enter both parts straight into the plugin settings; do not save them to a file in your repository. AWS prefers temporary credentials to long-term keys, but the transport does not support them.

## 3. Plugin settings

[In the admin](README.md#plugin-settings):

| Setting | Value |
|---------|-------|
| From address | `news@example.com`, the one in the policy |
| Amazon SES: Region | `us-east-1` |
| Amazon SES: Access key id | from step 2 |
| Amazon SES: Secret access key | from step 2 |
| Amazon SES: Configuration set | leave empty unless you use one |
| Amazon SES: SNS topic ARN | from step 4, **before** subscribing |

## 4. Bounce and complaint reports

SES publishes to an SNS topic, and SNS posts to
`https://example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=ses`.

The order matters:

1. Create the topic.
2. Replace its access policy with one that allows SES to publish to it.
3. Put its ARN in the **SNS topic ARN** setting. The site refuses everything else, the subscription request included.
4. Subscribe the site, with raw message delivery **off** (it removes the signature).
5. Once the subscription is confirmed, tell SES to publish bounces and complaints to the topic. AWS lists a [subscribed endpoint as a prerequisite](https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html) of this step.

Keeping what could not be delivered (a longer retry and a dead-letter queue) is strongly advised: [why](../../packages/ses/README.md#bounces-and-complaints).

Anyone who can publish to the topic can suppress addresses, so give nothing else that permission.

A new topic's default access policy lets [the account that owns it](https://docs.aws.amazon.com/sns/latest/dg/sns-create-topic.html) publish. **Replace it** with the one below rather than adding to it, as every method here does. AWS's SES page says to add the statement, which leaves the default in place. Users and roles of your account whose own IAM policies allow `sns:Publish` on the topic can still publish after replacing it.

The topic's access policy, saved as `topic-policy.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "ses.amazonaws.com" },
      "Action": "sns:Publish",
      "Resource": "arn:aws:sns:us-east-1:123456789012:newsletter-ses-reports",
      "Condition": {
        "StringEquals": {
          "AWS:SourceAccount": "123456789012",
          "AWS:SourceArn": "arn:aws:ses:us-east-1:123456789012:identity/example.com"
        }
      }
    }
  ]
}
```

The retry policy, saved as `delivery-policy.json` (about 50 minutes; an hour is the most SNS allows):

```json
{
  "healthyRetryPolicy": {
    "minDelayTarget": 20,
    "maxDelayTarget": 300,
    "numRetries": 14,
    "numMaxDelayRetries": 7,
    "backoffFunction": "linear"
  }
}
```

The dead-letter queue's access policy, which lets only this topic send to it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "sns.amazonaws.com" },
      "Action": "sqs:SendMessage",
      "Resource": "arn:aws:sqs:us-east-1:123456789012:newsletter-ses-dlq",
      "Condition": { "ArnEquals": { "aws:SourceArn": "arn:aws:sns:us-east-1:123456789012:newsletter-ses-reports" } }
    }
  ]
}
```

### Console

1. [SNS console](https://console.aws.amazon.com/sns/): **Topics**, **Create topic**, type **Standard** (SES cannot use FIFO), name `newsletter-ses-reports`. Under **Delivery retry policy (HTTP/S)** set the retry values above, then **Create topic**.
2. On the topic, **Edit**, open **Access policy**, and in the JSON editor **replace the whole policy** with the one above (`topic-policy.json`). **Save changes**.
3. Copy the topic's ARN into the plugin's **SNS topic ARN** setting and save.
4. Dead-letter queue: in the [SQS console](https://console.aws.amazon.com/sqs/), **Create queue** (standard) `newsletter-ses-dlq`, **Message retention period** 14 days, and an **Access policy** with the policy above.
5. In SNS: **Subscriptions**, **Create subscription**: the topic's ARN, protocol **HTTPS**, the endpoint above, raw message delivery off. Under **Redrive policy (dead-letter queue)** enable it with the queue's ARN. **Create subscription**.
6. The site confirms the subscription itself. Refresh and check it no longer shows as pending. If it does, check the ARN setting and the site's log, then create the subscription again.
7. Once it is confirmed, in the SES console: **Identities**, your domain, **Notifications** tab, **Feedback notifications**, **Edit**: choose the topic for **Bounce** and **Complaint**, **Save changes**.

The console steps leave the topic signing with SHA-1 (`SignatureVersion` 1), which the plugin accepts. SHA-256 is better; set it with the one CLI command below or with Terraform.

### AWS CLI

```sh
aws sns create-topic --name newsletter-ses-reports    # prints the TopicArn
TOPIC=arn:aws:sns:us-east-1:123456789012:newsletter-ses-reports
aws sns set-topic-attributes --topic-arn $TOPIC \
  --attribute-name SignatureVersion --attribute-value 2
aws sns set-topic-attributes --topic-arn $TOPIC \
  --attribute-name Policy --attribute-value file://topic-policy.json
```

The second command **replaces** the topic's default access policy. You can still manage the topic through your own IAM permissions.

Now put the ARN in the plugin's **SNS topic ARN** setting. Then the dead-letter queue, with the policy above, saved as `dlq-attributes.json` (`Policy` is that JSON inside a string):

```json
{
  "Policy": "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"sns.amazonaws.com\"},\"Action\":\"sqs:SendMessage\",\"Resource\":\"arn:aws:sqs:us-east-1:123456789012:newsletter-ses-dlq\",\"Condition\":{\"ArnEquals\":{\"aws:SourceArn\":\"arn:aws:sns:us-east-1:123456789012:newsletter-ses-reports\"}}}]}",
  "MessageRetentionPeriod": "1209600"
}
```

```sh
aws sqs create-queue --queue-name newsletter-ses-dlq    # prints the QueueUrl
aws sqs set-queue-attributes \
  --queue-url https://sqs.us-east-1.amazonaws.com/123456789012/newsletter-ses-dlq \
  --attributes file://dlq-attributes.json

aws sns subscribe --topic-arn $TOPIC --protocol https \
  --notification-endpoint "https://example.com/_emdash/api/plugins/emdash-newsletter/email-events?transport=ses" \
  --return-subscription-arn    # prints the subscription's ARN
aws sns list-subscriptions-by-topic --topic-arn $TOPIC    # SubscriptionArn is an ARN once confirmed
```

Then, with the subscription's ARN in `SUBSCRIPTION` and confirmed:

```sh
aws sns set-subscription-attributes --subscription-arn $SUBSCRIPTION \
  --attribute-name DeliveryPolicy --attribute-value file://delivery-policy.json
aws sns set-subscription-attributes --subscription-arn $SUBSCRIPTION \
  --attribute-name RedrivePolicy \
  --attribute-value '{"deadLetterTargetArn":"arn:aws:sqs:us-east-1:123456789012:newsletter-ses-dlq"}'

aws ses set-identity-notification-topic --identity example.com \
  --notification-type Bounce --sns-topic $TOPIC
aws ses set-identity-notification-topic --identity example.com \
  --notification-type Complaint --sns-topic $TOPIC
```

The last two are `aws ses` (API version 1), not `sesv2`, which has no command for identity notifications.

### Terraform

The subscription is made in a **second apply**, after the topic's ARN is in the plugin's settings.

```hcl
variable "subscribe" {
  description = "Set to true once the topic ARN is saved in the plugin's settings."
  default     = false
}

resource "aws_sns_topic" "reports" {
  name              = "newsletter-ses-reports"
  signature_version = 2
}

output "topic_arn" { value = aws_sns_topic.reports.arn }

resource "aws_sns_topic_policy" "reports" {
  arn = aws_sns_topic.reports.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ses.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.reports.arn
      Condition = { StringEquals = {
        "AWS:SourceAccount" = data.aws_caller_identity.current.account_id
        "AWS:SourceArn"     = local.identity_arn
      } }
    }]
  })
}

resource "aws_sqs_queue" "reports_dlq" {
  name                      = "newsletter-ses-dlq"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue_policy" "reports_dlq" {
  queue_url = aws_sqs_queue.reports_dlq.url
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.reports_dlq.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.reports.arn } }
    }]
  })
}

resource "aws_sns_topic_subscription" "site" {
  count                  = var.subscribe ? 1 : 0
  topic_arn              = aws_sns_topic.reports.arn
  protocol               = "https"
  endpoint               = "${var.site_url}/_emdash/api/plugins/emdash-newsletter/email-events?transport=ses"
  endpoint_auto_confirms = true
  raw_message_delivery   = false
  delivery_policy = jsonencode({
    healthyRetryPolicy = {
      minDelayTarget     = 20
      maxDelayTarget     = 300
      numRetries         = 14
      numMaxDelayRetries = 7
      backoffFunction    = "linear"
    }
  })
  redrive_policy = jsonencode({ deadLetterTargetArn = aws_sqs_queue.reports_dlq.arn })
  depends_on     = [aws_sqs_queue_policy.reports_dlq]
}

# Only with the subscription: AWS lists a subscribed endpoint as a prerequisite.
resource "aws_ses_identity_notification_topic" "reports" {
  for_each          = var.subscribe ? toset(["Bounce", "Complaint"]) : toset([])
  identity          = var.domain
  notification_type = each.key
  topic_arn         = aws_sns_topic.reports.arn
  # With section 1 in Terraform, also list aws_sesv2_email_identity.sending here.
  depends_on = [aws_sns_topic_policy.reports, aws_sns_topic_subscription.site]
}
```

Run `terraform apply`, save the `topic_arn` output in the plugin's settings, then `terraform apply -var subscribe=true`. The second apply makes the subscription and then sets the identity's **Bounce** and **Complaint** topic. Then put `subscribe = true` in `terraform.tfvars` (or a file named `*.auto.tfvars`), which Terraform loads by itself: otherwise the next plain apply removes the subscription and both identity topics. The provider cannot delete a subscription that was never confirmed.

To build it all again from nothing with `subscribe = true` already saved, set it to `false` for the first apply. If you leave it `true` and section 1 is in Terraform, add the identity to `depends_on` as the comment above says, or the topics can be set before the identity exists. The line is not there by default because a reader who made the identity by console or CLI has no such resource.

### A configuration set instead

A configuration set with an SNS [event destination](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-add-event-destination-sns.html) for bounces and complaints also works. It only reports email sent with that set, the topic policy's `AWS:SourceArn` is then the configuration set's ARN, and the IAM policy must include the set. **Use one of the two ways, not both.** These guides do not cover it further.

### Emailed feedback

SES may also email bounces and complaints to the From address. Once the topic receives both, you may turn that off: **Notifications** tab, **Email Feedback Forwarding**, **Edit**.

## 5. SES's suppression list

SES's own account-level list holds back an address even if its report to your site was lost. It is separate from the plugin's [suppressions](../../README.md#suppressed-addresses): neither reads the other. It applies to the whole account in that region.

- **Console:** **Configuration**, **Suppression list**, **Account-level settings**, **Edit**: enable it for bounces and complaints, **Save changes**.
- **CLI:** `aws sesv2 put-account-suppression-attributes --suppressed-reasons BOUNCE COMPLAINT`
- **Terraform:**

  ```hcl
  resource "aws_sesv2_account_suppression_attributes" "account" {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
  ```

To lift an address, remove it **both** here and on the plugin's **Suppressions** page: on the console's **Suppression list** page select it and **Remove**, or `aws sesv2 delete-suppressed-destination --email-address reader@example.org`. Lift a complaint only if the person asks. Removing an individual address is not an action Terraform manages here.

## 6. Test with the mailbox simulator

The [mailbox simulator](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html) works in the sandbox, and does not count towards your bounce or complaint rates. Messages are billed as usual.

| Address | What SES reports |
|---------|------------------|
| `success@simulator.amazonses.com` | Delivered |
| `bounce@simulator.amazonses.com` | Permanent bounce (not added to SES's suppression list) |
| `complaint@simulator.amazonses.com` | Complaint |
| `suppressionlist@simulator.amazonses.com` | Hard bounce, as for a suppressed address |

### From the admin (tests the whole path)

1. Note your **Test address** setting, and set it to `bounce@simulator.amazonses.com`.
2. **Plugins**, **Round-up**: choose a published post, **Preview**, **Send test email**.
3. Within a few minutes the site's log should show `newsletter address suppressed`.
4. **Plugins**, **Suppressions**, look up the address: it should say it bounced.
5. Repeat with `complaint@simulator.amazonses.com`.
6. Put your **Test address** back.

### From the command line (tests SES to site)

This sends as you, not as the plugin's user, so it does not test the access key or the IAM policy.

```sh
aws sesv2 send-email --from-email-address news@example.com \
  --destination ToAddresses=bounce@simulator.amazonses.com \
  --content '{"Simple":{"Subject":{"Data":"Bounce test"},"Body":{"Text":{"Data":"Test"}}}}'
```

### If nothing is logged

- Is the subscription confirmed, and is the identity's **Bounce** and **Complaint** topic set?
- Does the topic's access policy allow `ses.amazonaws.com`?
- A `403` answer means the ARN setting does not match the topic; SNS does not retry it. A `503` means a setting is missing or the certificate could not be fetched.
- Is a firewall, bot challenge or rate limit in front of the route?
- Messages that could not be delivered are in the dead-letter queue.

Terraform has nothing to run here: sending a test is an action.

## 7. Leave the sandbox

Only after the test above works. Console: **Account dashboard**, then in the sandbox warning **View Get set up page**, **Request production access**. Or:

```sh
aws sesv2 put-account-details --production-access-enabled --mail-type MARKETING \
  --website-url https://example.com --contact-language EN \
  --additional-contact-email-addresses you@example.org
```

AWS calls one-to-many mail `MARKETING` and one-to-one mail triggered by the reader `TRANSACTIONAL`; a newsletter is the former. These guides give no Terraform way to ask.

## What could not be checked

Nothing was run against AWS, Cloudflare or a site, and no Terraform here was validated or applied (only read against the providers' documentation). In particular:

- the exact wording of some console buttons, such as the SNS subscription's pending state and attaching a policy while creating a user;
- whether SES's sandbox also checks the IAM policy against the simulator's address: if the admin test fails with `SesAccessDeniedForRecipient`, see [IAM policy](../../packages/ses/README.md#iam-policy);
- that subscribing again makes SNS send a new confirmation;
- that `terraform apply` leaves the delivery and redrive policies unchanged on later runs;
- whether the SNS console can set `SignatureVersion`.

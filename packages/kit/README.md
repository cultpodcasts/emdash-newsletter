# @cultpodcasts/emdash-newsletter-kit

[Kit](https://kit.com/) (formerly ConvertKit) as the holder of the mailing list, for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It manages the list only: an email transport still sends.

**In development, and not published. The plugin can take it as its [`contactService`](../../README.md#contact-service). It has never been run against Kit.** It implements the plugin's `ContactService` interface ([`contact-service.ts`](../core/src/contact-service.ts)).

## Two things Kit's API cannot do

- **Subscribe again someone who has left.** Unsubscribing, and a bounce or complaint, put the subscriber in Kit's `cancelled` state, which its API does not undo. Signing up again on your site then fails (`KitNotActive`): they need a Kit form, or you. This covers leaving the last newsletter, as someone who left is [kept, blocked](https://github.com/cultpodcasts/freedomtimes/issues/351). So does a subscriber Kit holds as not yet confirmed (`inactive`).
- **Delete a subscriber.** Erasing unsubscribes them, removes the site's tags and the proof of consent, then fails (`KitDeletionNotAllowed`) so that you delete them in Kit's own screens. It never reports success: Kit's list, the only way to find an address, can be minutes behind, so an address it does not show may still be held.

## What it does in Kit

| | |
|-|-|
| A newsletter | One Kit tag |
| Proof of consent | JSON in a custom field, `newsletter_consent` unless set otherwise |
| Subscribing | Creates the subscriber if not listed, saves the proof and reads it back, then adds the tag |
| Unsubscribing from one newsletter | Removes the tag and its proof |
| Unsubscribing from all, or from the last newsletter left | Also unsubscribes them in Kit (`cancelled`), which stops every email of the account to them |
| A bounce or complaint | Unsubscribes them in Kit |

## Kit's lists lag its writes

Kit says its [lists are eventually consistent](https://developers.kit.com/api-reference/eventual-consistency.md), usually by about 30 seconds and up to 5 minutes. A subscriber read by id, and the answer to a write, are current. So the proof of consent, which is on the subscriber, decides what someone has, and unsubscribing removes tags by id. What only a list can answer may be behind:

- an address added minutes ago may not be found: a bounce or complaint for it then blocks nothing in Kit, and a data export says Kit holds nothing;
- the recipients of a newsletter may briefly include someone who has just left it. Look each one up before sending.

## Settings

Before using it, make a tag for each newsletter and a custom field for proof of consent.

| Setting | |
|---------|-|
| API key | A v4 key, a `secret` setting, stored encrypted by EmDash |
| Tag IDs | The tag for each newsletter, such as `weekly=3` |
| Consent field | The custom field's key. Empty means `newsletter_consent` |

## What is untested

Written from [Kit's API reference](https://developers.kit.com/llms.txt) (read 2 January 2027) and tested against a fake built from the same pages, so the tests show nothing about Kit itself. To check with a real account:

- how long a custom field value can be, and whether Kit gives it back unchanged;
- whether the subscribers of a tag carry custom fields, which the proof is read from, and where `total_count` is given;
- what unsubscribing or tagging someone already `cancelled` answers;
- what removing a tag someone does not have answers (a 404 is taken as a wrong tag id);
- whether creating a subscriber Kit already holds, with no name given, leaves their name;
- whether Kit's unsubscribe takes someone not yet confirmed (`inactive`);
- whether someone deleted in Kit's screens can be added again through the API;
- the rate limit, documented as 120 requests a minute for an API key. One signup takes about 10.

Kit takes the email address in the request's URL when it looks someone up, so a host that logs outgoing URLs logs it.

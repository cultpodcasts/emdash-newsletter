# @cultpodcasts/emdash-newsletter-brevo

[Brevo](https://www.brevo.com/) as the holder of the mailing list, for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It manages the list only: an email transport still sends.

**In development. The plugin cannot use it yet, so there is nothing to set up, and it is not published. It has never been run against Brevo.** It implements the plugin's `ContactService` interface ([`contact-service.ts`](../core/src/contact-service.ts)).

## What it does in Brevo

| | |
|-|-|
| A newsletter | One Brevo list |
| Subscribing | Creates or updates the contact, adds it to the list, and clears its email campaign block |
| Unsubscribing from one newsletter | Removes the contact from that list |
| Unsubscribing from all, or a bounce or complaint | Blocks the contact for email campaigns |
| Erasing | Deletes the contact |

The block is on the contact, so it stops every campaign of the Brevo account to that address, not only this site's.

## Settings

| Setting | |
|---------|-|
| API key | A `secret` setting, stored encrypted by EmDash |
| List IDs | The list for each newsletter, such as `weekly=3` |

## What is untested

Written from [Brevo's API reference](https://developers.brevo.com/reference/get-contact-info) (read 1 January 2027) and tested against a fake built from the same pages, so the tests show nothing about Brevo itself. To check with a real account:

- whether adding a contact back to a list, and `emailBlacklisted: false`, undo an unsubscribe made through Brevo (`listUnsubscribed`). If not, subscribing fails with `BrevoStillUnsubscribed`;
- what an update through `POST /contacts` answers, and `GET` and `PUT` with a numeric contact id and no `identifierType`;
- what `uniqueSubscribers` and `totalBlacklisted` of a list count;
- whether the order of a list's pages is stable. Pages are counted by offset, so a change to the list between them can repeat or skip people;
- the rate limits (documented as 10 requests a second on the contacts endpoints for ordinary accounts);
- whether Brevo's restriction of API keys to known IP addresses rejects a host such as Cloudflare Workers.

Brevo takes the email address in the request's URL, so a host that logs outgoing URLs logs it.

# @cultpodcasts/emdash-newsletter-brevo

[Brevo](https://www.brevo.com/) as the holder of the mailing list, for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It manages the list only: an email transport still sends.

**In development. The plugin cannot use it yet, so there is nothing to set up, and it is not published. It has never been run against Brevo.** It implements the plugin's `ContactService` interface ([`contact-service.ts`](../core/src/contact-service.ts)).

## What it does in Brevo

| | |
|-|-|
| A newsletter | One Brevo list |
| Proof of consent | JSON in a text contact attribute, `NEWSLETTER_CONSENT` unless set otherwise |
| Subscribing | Creates or updates the contact, adds it to the list and saves the proof. Only then is a campaign block cleared. Where the proof reads back changed, the contact is taken off the lists just added, and off any asked for that it holds no proof for |
| Unsubscribing from one newsletter | Removes the contact from that list, and its proof |
| Unsubscribing from all, or from the last newsletter left | Also blocks the contact for email campaigns (provisional, [freedomtimes#351](https://github.com/cultpodcasts/freedomtimes/issues/351)) |
| A bounce or complaint | Blocks the contact |
| Erasing | Deletes the contact, which Brevo refuses for some (a registered contact): `BrevoDeletionNotAllowed` |

The block is on the contact, so it stops every campaign of the Brevo account to that address, not only this site's.

Signing up again clears a block only for what was just confirmed: the site's other lists are removed from the contact first. It is not cleared, and signing up fails, when

- the block also holds back a list that is not one of this site's (`BrevoBlockCoversOtherLists`);
- Brevo records an unsubscribe from a list asked for (`BrevoStillUnsubscribed`).

Such a person needs Brevo's own signup form, or the account's owner. Segments and campaigns made in Brevo are not looked at: an unblocked contact may be in one.

## Settings

Before using it, make a contact attribute of type **text** in Brevo for proof of consent.

| Setting | |
|---------|-|
| API key | A `secret` setting, stored encrypted by EmDash |
| List IDs | The list for each newsletter, such as `weekly=3` |
| Consent attribute | The text attribute's name. Empty means `NEWSLETTER_CONSENT` |

## What is untested

Written from [Brevo's API reference](https://developers.brevo.com/reference/get-contact-info) (read 1 January 2027) and tested against a fake built from the same pages, so the tests show nothing about Brevo itself. To check with a real account:

- whether adding a contact back to a list, or `emailBlacklisted: false`, changes an unsubscribe Brevo holds for a list (`listUnsubscribed`);
- whether an update that does not mention `emailBlacklisted` leaves a block in place, as subscribing assumes until its last step;
- how long a text attribute can be, and whether Brevo gives it back unchanged;
- what an update through `POST /contacts` answers, and `GET` and `PUT` with a numeric contact id and no `identifierType`;
- what `uniqueSubscribers` and `totalBlacklisted` of a list count;
- whether the order of a list's pages is stable. Pages are counted by offset, so a change to the list between them can repeat or skip people;
- the rate limits (documented as 10 requests a second on the contacts endpoints for ordinary accounts);
- whether Brevo's restriction of API keys to known IP addresses rejects a host such as Cloudflare Workers.

Brevo takes the email address in the request's URL, so a host that logs outgoing URLs logs it.

# @cultpodcasts/emdash-newsletter-mailchimp

[Mailchimp](https://mailchimp.com/) as the holder of the mailing list, for the [EmDash newsletter plugin](https://github.com/cultpodcasts/emdash-newsletter#readme). It manages the list only: an email transport still sends.

**In development, and not published. The plugin can take it as its [`contactService`](../../README.md#contact-service). It has never been run against Mailchimp.** It implements the plugin's `ContactService` interface ([`contact-service.ts`](../core/src/contact-service.ts)).

## What it does in Mailchimp

| | |
|-|-|
| A newsletter | One group ("interest") of one audience |
| Proof of consent | A text merge field for each newsletter, as a short JSON list |
| Subscribing | Saves the proof and reads it back, then adds the group. A block is lifted last |
| Unsubscribing from one newsletter | Removes the group and its proof |
| Unsubscribing from all, or from the last newsletter left | Also unsubscribes them from the audience, which stops every campaign of it to them |
| A bounce or complaint | Unsubscribes them from the audience |
| Erasing | Deletes permanently |

## Who cannot be subscribed again

Their unsubscribe is from the whole audience. Where they are also in a group that is not one of this site's, signing up here again is refused (`MailchimpBlockCoversOtherGroups`) rather than making that mailable too. Tags and segments are not looked at.

Mailchimp may refuse to let its API subscribe again someone who unsubscribed through its own links or complained (`MailchimpComplianceState`), or whose details were permanently deleted (`MailchimpForgotten`). They need Mailchimp's own signup form. Mailchimp also bills unsubscribed contacts.

## Settings

Before using it, make in your audience a group category with a group for each newsletter, and a **text** merge field for each newsletter's proof of consent.

| Setting | |
|---------|-|
| API key | A `secret` setting, stored encrypted by EmDash. Its ending, such as `-us6`, says which server is called |
| Audience ID | |
| Group category ID | |
| Group IDs | The group for each newsletter, such as `weekly=9143cf3bd1` |
| Consent fields | The merge field tag for each newsletter, such as `weekly=CONSWEEK` |

## What is untested

Written from [Mailchimp's API reference](https://mailchimp.com/developer/marketing/api/) (read 2 January 2027) and tested against a fake built from it, so the tests show nothing about Mailchimp itself. To check with a real account:

- the names of its refusals to subscribe again, which the reference pages read do not give;
- that the server is the ending of the API key, which they do not give either;
- whether a proof fits in a text merge field (255 bytes; a longer one is refused before anything is written), and comes back unchanged. If Mailchimp did not keep a proof that fits, a new member would be left subscribed, in no group;
- whether someone the API unsubscribed can be subscribed again through it, and what a `cleaned` address answers;
- whether `total_items` and the list of members honour the group filter, and include every status when none is asked;
- the order of a list's pages. They are counted by offset, so a change between them can repeat or skip people;
- rate limits (10 requests at once). One signup takes about 8.

A host that logs outgoing URLs logs a hash of the address (MD5), which anyone who guesses the address can match.

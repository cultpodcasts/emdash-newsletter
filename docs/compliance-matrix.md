# Compliance matrix

Which written privacy and email rules the tests check, and what they cannot check ([cultpodcasts/freedomtimes#315](https://github.com/cultpodcasts/freedomtimes/issues/315)).

**Passing tests show that the code behaves as the rules here are written. They are not legal advice or proof of compliance.** What each law asks for is summarised from general knowledge and has not been checked against current legal texts. The legal review on [#301](https://github.com/cultpodcasts/freedomtimes/issues/301) still stands.

## Where the list of regulations comes from

- [#43](https://github.com/cultpodcasts/freedomtimes/issues/43): UK and EU GDPR, ePrivacy and PECR, CAN-SPAM, CCPA and CPRA "where their thresholds apply", CASL (Canada), the Spam Act (Australia) and LGPD (Brazil), built "to the strictest rule for everyone".
- The [Freedom Times privacy policy](https://freedomtimes.news/privacy-policy), as read on 30 December 2026: it names only GDPR (EU and UK residents). It also makes promises of its own, listed below as "Site policy".

## Tests

The codes start the names of the tests in [`test/privacy-rules.test.mjs`](../test/privacy-rules.test.mjs). The journeys in [`test/e2e.test.mjs`](../test/e2e.test.mjs) follow a person from the signup form to erasure. Both run the plugin in EmDash's runtime, behind its auth middleware, with the Amazon SES, Postmark and Resend transports talking to stand-ins in memory ([`test/email-world.mjs`](../test/email-world.mjs)).

A rule marked **not met** is a test that is expected to fail, with its ticket.

| Regulation | Requirement | Tests | State |
|------------|-------------|-------|-------|
| GDPR art. 6, 7; PECR reg. 22; CASL; Spam Act; LGPD art. 7, 8 | Consent before any marketing email | C1, C5, e2e | Met |
| GDPR art. 4(11), 7; PECR | Consent is an unticked, positive act | C2, C3 | Met for the plugin's page and documented form. A site's own form is not tested |
| GDPR art. 7(1); CASL | Consent can be proved | C4, A1 | Met while subscribed. The proof is deleted on unsubscribing (#43) |
| GDPR art. 7(3); PECR; CAN-SPAM; CASL; Spam Act | Withdrawal in every message, as easy as consent, honoured promptly, without sign-in | W1, W2, e2e | Met |
| RFC 8058 (mail providers' rule for bulk senders) | One-click unsubscribe | W1, e2e | Headers and request met. Whether DKIM covers them is not testable here |
| CAN-SPAM; CASL; Spam Act | Honest sender and subject, postal address in each newsletter | N1, N2 | Met |
| GDPR art. 13; PECR; LGPD art. 9 | People are told what is kept, why and for how long | N3, N4 | Met for the facts tested |
| Decision #301 | The notice gives the 30-day record retention and how a requester is checked | N5 | **Not met**, [#318](https://github.com/cultpodcasts/freedomtimes/issues/318) |
| GDPR art. 15, 20; CCPA; LGPD art. 18 | A copy of one person's data | A1, e2e | Met: an admin copies JSON from the page |
| GDPR art. 17; CCPA; LGPD art. 18 | Erasure | R4, R5, e2e | Met, keeping what #301 allows |
| GDPR art. 17(3), 21; CAN-SPAM; CASL | Someone who has objected stays unemailed | R4, R5, W3, e2e | Met |
| GDPR art. 5(1)(c) | Only what is needed: no names, IP addresses or tracking | M1, M2 | Met in the plugin's storage. Server logs are outside it |
| GDPR art. 5(1)(e) | Unconfirmed signups and used links are not kept | R1, R2 | Met where the scheduled task runs |
| Decisions #303, #301 | Unsubscribing deletes delivery records; unfinished sends keep a short note | R3, R6 | Met |
| Decision #301 | Delivery records deleted 30 days after a send finishes | R7 | **Not met**, [#316](https://github.com/cultpodcasts/freedomtimes/issues/316) |
| Decision #301 (with #243) | Subscriber data, delivery records included, held apart from article data | R8 | **Not met**, [#317](https://github.com/cultpodcasts/freedomtimes/issues/317) |
| GDPR art. 25, 32 | Addresses encrypted at rest; none in logs | S1, S2 | Met. The key's safekeeping is not testable here |
| GDPR art. 32; #43, #299 | Only signed-in admins see addresses; API tokens and MCP tools get counts | S3, S4, S5 | Met, within the [limits of an admin token](../README.md#what-an-api-token-can-see) |
| Decision #295 | A report is taken from an anonymous caller only with the service's proof | S6 | Met in the plugin. The locked-staging exception is the site's guard, not tested here |
| Decision #293 | Admins may lift any bounce or complaint, never an unsubscribe | W3, e2e | Met |
| Decision #296 | Someone who unsubscribed may sign up again | C5, e2e | Met |
| Decision #297 | No send times kept after unsubscribing | R4 | Met |

## What no test here can check

- A data processing agreement with each email service and database host, and their own retention.
- Where data is held and the lawfulness of international transfers (GDPR chapter V).
- A lawful basis statement, the list of rights and the right to complain in the site's policy (GDPR art. 13): the plugin's text does not claim to give them.
- Database backups: kept at most 30 days, and erasures and unsubscribes applied again after a restore, before anything is sent (#301). Both are the site's operations.
- That a request for access or erasure really is from that person, and that it is answered in time.
- Breach detection and notification (GDPR art. 33, 34), records of processing, and any registration with a regulator.
- The real services: delivery, DKIM, their suppression lists, and how their reports actually arrive.
- That the scheduled tasks run on the live site, and that the site's signup form and privacy page are right.
- Legal review of the wording.

## Unclear: for Jon

These have not been decided, and no test assumes an answer.

1. **Site policy, 30 days.** It says personal information is removed "within 30 days of any request". The plugin keeps a keyed hash of an unsubscribed or erased address with no time limit (decided on #301), and a short note for a send that never finishes. Does the site's wording need to say so?
2. **Site policy, scope.** It says the services collect no personal information beyond what is volunteered to communicate, and does not mention a newsletter. The plugin's sections have to be placed in it (#245).
3. **CCPA and CPRA thresholds.** #43 applies them "where their thresholds apply". Whether Freedom Times meets one is not established.
4. **CASL and the confirmation email.** The request to confirm names the site but has no postal address or contact. CASL sets requirements for a request for consent: does this email count as one?
5. **Other regions.** #43 also says "other regional privacy controls". No law beyond those above is listed (for example, Switzerland's FADP).

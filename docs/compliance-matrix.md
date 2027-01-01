# Compliance matrix

Which written privacy and email rules the tests check, and what they cannot check ([cultpodcasts/freedomtimes#315](https://github.com/cultpodcasts/freedomtimes/issues/315)).

**Passing tests show that the code behaves as the rules here are written. They are not legal advice or proof of compliance.** What each law asks for is summarised from general knowledge and has not been checked against current legal texts, except where the end of this page says what was read. The legal review on [#301](https://github.com/cultpodcasts/freedomtimes/issues/301) still stands.

## Where the list of regulations comes from

- [#43](https://github.com/cultpodcasts/freedomtimes/issues/43): UK and EU GDPR, ePrivacy and PECR, CAN-SPAM, CCPA and CPRA "where their thresholds apply", CASL (Canada), the Spam Act (Australia) and LGPD (Brazil), built "to the strictest rule for everyone".
- The [Freedom Times privacy policy](https://freedomtimes.news/privacy-policy), as read on 30 December 2026: it names only GDPR (EU and UK residents). It also makes promises of its own, listed below as "Site policy".
- Switzerland, the FADP and the Unfair Competition Act (UCA art. 3(1)(o)): added on Jon's answer of 30 December 2026 ([#318](https://github.com/cultpodcasts/freedomtimes/issues/318), [#321](https://github.com/cultpodcasts/freedomtimes/issues/321)). See the end of this page.

## Tests

The codes start the names of the tests in [`test/privacy-rules.test.mjs`](../test/privacy-rules.test.mjs). The journeys in [`test/e2e.test.mjs`](../test/e2e.test.mjs) follow a person from the signup form to erasure. Both run the plugin in EmDash's runtime, behind its auth middleware, with the Amazon SES, Postmark and Resend transports talking to stand-ins in memory ([`test/email-world.mjs`](../test/email-world.mjs)).

| Regulation | Requirement | Tests | State |
|------------|-------------|-------|-------|
| GDPR art. 6, 7; PECR reg. 22; CASL; Spam Act; LGPD art. 7, 8 | Consent before any marketing email | C1, C5, e2e | Met |
| GDPR art. 4(11), 7; PECR | Consent is an unticked, positive act | C2, C3 | Met for the plugin's page and documented form. A site's own form is not tested |
| GDPR art. 7(1); CASL | Consent can be proved | C4, A1 | Met while subscribed. The proof is deleted on unsubscribing (#43) |
| GDPR art. 7(3); PECR; CAN-SPAM; CASL; Spam Act | Withdrawal in every newsletter and already-subscribed email, as easy as consent, honoured promptly, without sign-in | W1, W2, e2e | Met |
| RFC 8058 (mail providers' rule for bulk senders) | One-click unsubscribe | W1, e2e | Headers and request met. Whether DKIM covers them is not testable here |
| CAN-SPAM; CASL; Spam Act | Honest sender and subject, postal address in each newsletter | N1, N2, N10, N11 | Met while "Meet CAN-SPAM" or "Meet CASL" is on, as both are unless switched off |
| CASL (SOR/2012-36 s. 4) | A request for consent names the sender, with a mailing address, a contact and that consent can be withdrawn | N6, N8 | Met for what the plugin gives the signup form and for the documented form. A site's own form is not tested |
| CASL (SOR/2012-36 s. 2) and #321 | The confirmation and already-subscribed emails and each newsletter name the sender, mailing address and contact; the first two also say consent can be withdrawn | N7, N1, N2, e2e | Met. That the address and contact are real and kept working is the site's to check |
| #321, Jon's ruling | A site may switch CASL off: signup and approval then need no contact, and CASL's details are left out. CAN-SPAM's postal address (while that is on) and unsubscribing still hold | N9, N11 | Met. **With it off, the site does not meet CASL for Canadian recipients**, and the CASL rows above do not apply |
| #321, Jon's ruling | A site may switch CAN-SPAM off: newsletters can then go without a postal address, unless CASL needs one. The sender's name and unsubscribe links stay | N11 | Met. **With it off, the site does not meet CAN-SPAM for US recipients**, and the CAN-SPAM rows here do not apply |
| GDPR art. 13; PECR; LGPD art. 9 | People are told what is kept, why and for how long | N3, N4 | Met for the facts tested |
| Decision #301 | The notice gives the 30-day record retention and how a requester is checked | N5 | Met in the text. It says requests come by email only where `privacy.contact` holds an email address. Checking the requester is the site's to do |
| #318, Jon's ruling (ICO guidance) | The notice says what is kept of an unsubscribed or erased address is a minimal suppression record, and links the ICO | N12 | Met. The site's page has to show the link |
| Swiss FADP art. 19(4) | The countries data is sent to, and the safeguard, are named | N13 | Met only where the site gives them. **None are given by default** |
| Swiss FADP art. 25 | A person's copy of their data says how long it is kept | A1 | Met for the retention periods |
| GDPR art. 15, 20; CCPA; LGPD art. 18 | A copy of one person's data | A1, e2e | Met: an admin copies JSON from the page |
| GDPR art. 17; CCPA; LGPD art. 18 | Erasure | R4, R5, e2e | Met, keeping what #301 allows |
| GDPR art. 17(3), 21; CAN-SPAM; CASL | Someone who has objected stays unemailed | R4, R5, W3, e2e | Met |
| GDPR art. 5(1)(c) | Only what is needed: no names, IP addresses or tracking | M1, M2 | Met in the plugin's storage. Tracking is checked for Amazon SES and Postmark only; for Resend it is a domain setting (below). Server logs are outside it |
| GDPR art. 5(1)(e) | Unconfirmed signups and used links are not kept | R1, R2 | Met where the scheduled task runs |
| Decisions #303, #301 | Unsubscribing deletes delivery records; unfinished sends keep a short note | R3, R6 | Met |
| Decisions #301, #324 | Delivery records deleted 30 days after a send finishes or is cancelled | R7, R10 | Met where the scheduled task runs ([#316](https://github.com/cultpodcasts/freedomtimes/issues/316), [#324](https://github.com/cultpodcasts/freedomtimes/issues/324)). A cancelled send cannot be approved again after those 30 days. The records of a paused send are kept with no set time limit |
| Decision #301 (with #243) | Subscriber data, delivery records included, held apart from article data | R8, R9 | Met where the site is given a separate subscriber database ([#317](https://github.com/cultpodcasts/freedomtimes/issues/317)). Without one it is all in the site's database. Tried only against local SQLite |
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
- Database backups: kept at most 30 days, and erasures and unsubscribes applied again after a restore, before anything is sent (#301). The plugin can [record them for that](../README.md#record-for-restores) ([#357](https://github.com/cultpodcasts/freedomtimes/issues/357), tested in `test/sql-subscribers.test.mjs` against local SQLite and Postgres); giving it the database, keeping it apart and restoring are the site's operations.
- That a request for access or erasure really is from that person, checked as the privacy text says, and that it is answered in time.
- That the countries and safeguard a site names for transfers are complete and correct.
- Breach detection and notification (GDPR art. 33, 34), records of processing, and any registration with a regulator.
- The real services: delivery, DKIM, their suppression lists, and how their reports actually arrive.
- That Resend does not track opens or clicks. The transport [cannot turn tracking off](../packages/resend/README.md): it is a setting on the Resend domain, and M2 does not cover Resend. Click tracking there would also rewrite confirmation links.
- That the scheduled tasks run on the live site, and that the site's signup form and privacy page are right.
- Legal review of the wording.

## Unclear: for Jon, with his answers of 30 December 2026

No test assumes more than the table above says.

1. **Site policy, 30 days.** It says personal information is removed "within 30 days of any request". The plugin keeps a keyed hash of an unsubscribed or erased address with no time limit (decided on #301). **Answer:** follow the ICO's guidance and link to it ([#318](https://github.com/cultpodcasts/freedomtimes/issues/318)). The privacy text is to say the address is kept as a minimal suppression record, and the site policy needs it as a stated exception to the 30 days ([#245](https://github.com/cultpodcasts/freedomtimes/issues/245)). The plugin's text now says this and links to the first page below (N12); the site policy's exception is still to do.
   - [ICO: suppression lists, keep the minimum, no automatic right to be removed](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/direct-marketing-guidance/respect-peoples-preferences)
   - [ICO: privacy information gives the retention period or the criteria for it](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/the-right-to-be-informed/what-privacy-information-should-we-provide/)
   - The answer does not mention the short note kept for a send that never finishes.
2. **Site policy, scope.** It does not mention a newsletter. **Answer:** the newsletter's text goes into the site policy ([#245](https://github.com/cultpodcasts/freedomtimes/issues/245)).
3. **CCPA and CPRA thresholds.** **Answer:** they do not currently apply. Freedom Times earns well under the revenue threshold and does not sell or share personal information ([#318](https://github.com/cultpodcasts/freedomtimes/issues/318)). The newsletter is still built to their rights (#43). Recheck if revenue, advertising or tracking changes.
4. **CASL and the confirmation email.** **Answer:** comply. The signup form and the confirmation email are both to carry the sender's name, postal address, a contact and a statement that consent can be withdrawn ([#321](https://github.com/cultpodcasts/freedomtimes/issues/321)): built, and checked by N6 to N8. They apply while the "Meet CASL" setting is on, which it is unless switched off. **Jon, 30 December 2026:** CASL may be made opt-out. With it off the site does not meet CASL for Canadian recipients. **Jon, 30 December 2026:** address requirements under other privacy rules are to be opt-out too; the one found is CAN-SPAM's, switched by "Meet CAN-SPAM" (N11). The requirements were read on 30 December 2026 in [SOR/2012-36 as published in the Canada Gazette in 2012](https://gazette.gc.ca/rp-pr/p2/2012/2012-03-28/html/sor-dors36-eng.html) (ss. 2, 3 and 4), with [ISED's guidance](https://ised-isde.canada.ca/site/canada-anti-spam-legislation/en/getting-consent-send-email). Not read, because those sites refuse automated fetches: the current consolidated regulations, the Act itself and CRTC bulletin 2012-549. So later amendments, what section 10 of the Act asks of a consent request beyond these items, and whether the confirmation email counts as a commercial message are for the legal review ([#223](https://github.com/cultpodcasts/freedomtimes/issues/223)).
5. **Switzerland.** **Answer:** the [FADP](https://www.fedlex.admin.ch/eli/cc/2022/491/en) and [UCA art. 3(1)(o)](https://www.fedlex.admin.ch/eli/cc/1988/223_223_223/en) apply. FADP art. 19(4) asks for the countries personal data is sent to, and the safeguard, to be named ([#318](https://github.com/cultpodcasts/freedomtimes/issues/318)): the text names what the site gives (N13). Which countries and safeguard apply to Freedom Times is not yet decided. FADP art. 25 puts the retention period in a person's copy of their data (A1). Neither article was checked against the statute. The UCA's prior consent, correct sender and free, simple refusal were checked against the statute on 30 December 2026 and are noted on [#321](https://github.com/cultpodcasts/freedomtimes/issues/321); C1, W1 and N1 cover what they ask of the plugin.

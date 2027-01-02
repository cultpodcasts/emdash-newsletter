/**
 * The real send of an approved round-up, in batches.
 *
 * - A send holds a copy of exactly what was approved, its pictures included (pictures.ts). Editing
 *   the post, its files or the settings afterwards does not change what goes out.
 * - A send is one document per post and newsletter, so approving twice cannot make two.
 * - Before each email a delivery document is created for that subscriber, only if absent. Whoever
 *   creates it sends; nobody else ever does, whether a batch is repeated, resumed or run twice at
 *   once. An email whose outcome is unknown is therefore not tried again: at most once, never twice.
 *   Unsubscribing or erasing removes these only where the send can never run again (person.ts).
 *   A run that stops part way and leaves such a claim pauses the send, so that it is noticed.
 * - A claim is given back only for an email that certainly did not go. While another run may still
 *   give one back, the batch is not moved past it.
 * - The subscriber is read again just before sending, so someone who has unsubscribed is left out.
 * - Delivery records are kept where the list is (delivery-records.ts). None is looked for or made until
 *   all are there.
 * - A send that is "sent" can never run again, so its delivery records are deleted 30 days after it
 *   finished, and only its counts are kept.
 * - A cancelled send can be approved again for 30 days. Then it is made "closed", which can never be
 *   approved, and only after that are its records deleted in the same way. No other send's records
 *   are deleted by age.
 * - A restore of the subscriber database can bring deleted records back, so a send whose records are
 *   gone is looked through again from time to time.
 *
 * The lease on a send only stops two runners working it at once; nothing above depends on it.
 */
import type { PluginContext, StorageCollection } from "emdash";
import { sha256 } from "./crypto.js";
import { dropPictures, keepPictures, keptAttachments, unusedBy, type AttachedPicture, type LoadedPicture } from "./pictures.js";
import type { EmailAttachment } from "./transport.js";
import type { DeliveryRecords } from "./delivery-records.js";
import { applyTo, applyToAddress } from "./restore-record.js";
import { roundupMessage } from "./roundup-message.js";
import { errorName, loadMailer, type SignupConfig } from "./signup.js";
import type { Subscriber, SubscriberDocument } from "./subscribers.js";
import { unsubscribeLinks } from "./unsubscribe.js";
import type { Vault } from "./vault.js";

export const SEND_TASK = "send-roundup";
const SEND_SCHEDULE = "* * * * *";
/** Longer than any run: its time budget plus one send that does not answer. */
export const LEASE_MS = 2 * 60_000;
/** Emails refused or unanswered in a row before the send is paused. */
const PAUSE_AFTER_FAILURES = 5;
/** Runs in a row that sent nothing, for a reason that may pass, before the send is paused. */
const PAUSE_AFTER_STALLS = 10;
/**
 * How long after a send finishes, or is cancelled, its delivery records are kept
 * (cultpodcasts/freedomtimes#301, #324).
 */
export const DELIVERY_KEPT_DAYS = 30;
const DELIVERY_KEPT_MS = DELIVERY_KEPT_DAYS * 24 * 60 * 60_000;
/**
 * Pages of 100 expired records deleted in one run: about 25 queries with what goes round them, where
 * a host may allow one request only about 50 (Cloudflare's free plan).
 */
const EXPIRY_PAGES = 5;
const EXPIRY_RETRY_MS = 60 * 60_000;
/** Sends looked through in one run for records that have come back, and the rest after each pass. */
const SWEEP_SENDS = 50;
const SWEEP_REST_MS = 60 * 60_000;
const SWEEP = "sweeping-records";
/** Sends cancelled by an earlier build that are given their 30 days in one run. */
const TIMED_PER_RUN = 5;

export const SEND_INDEXES = ["status", "approvedAt", "recordsDue", "cancelledDue"];
export const DELIVERY_INDEXES = ["campaign", "state", "subscriber", ["campaign", "state"], ["campaign", "cut"]];

/** Everything an email is made from, apart from the recipient's own unsubscribe links. */
export interface Draft {
  /** The id of the post. */
  post: string;
  newsletter: string;
  newsletterName: string;
  site: string;
  siteUrl: string;
  pagePath: string;
  title: string;
  articleUrl: string;
  privacyUrl: string;
  postalAddress: string;
  /** The contact email or web address, or "". */
  contact: string;
  from: { email: string; name: string };
  /** Id of the email transport, or "". */
  transport: string;
  content: { html: string; text: string };
  /** What the HTML's `cid:` addresses name. Absent on one approved by an earlier build, which links them. */
  pictures?: AttachedPicture[];
}

/** What approval is bound to: any change to the draft changes it. */
export const digestOf = (draft: Draft) =>
  sha256(
    JSON.stringify({
      ...draft,
      // A smaller copy is bound by what it was made from, which its content id says (pictures.ts).
      ...(draft.pictures ? { pictures: draft.pictures.map((p) => (p.resized ? { ...p, size: 0 } : p)) } : {}),
    }),
  );

export interface Send {
  /** "closed" is a cancelled send whose 30 days are over: it can never be approved again. */
  status: "sending" | "paused" | "cancelled" | "closed" | "sent";
  approved: Draft;
  digest: string;
  approvedAt: string;
  /** The EmDash user who approved, or whose API token did. */
  approvedBy: string | null;
  /**
   * Where the next batch starts in the subscriber list. With a separate subscriber database it is a
   * reference to the position kept there, as the position itself names a subscriber.
   */
  cursor: string | null;
  /** With a contact service: this pass of its list has sent something, so another is needed. */
  fresh?: boolean;
  /** Set when delivery records of this send are in a separate subscriber database. */
  recordsApart?: true;
  leaseUntil: number;
  stalls: number;
  failures: number;
  /** Someone's record could not be read in this pass of the list, so it must not end as sent. */
  unread?: boolean;
  /** Why it is paused or not moving. Names settings and error kinds only. */
  problem: string | null;
  finishedAt?: string;
  /**
   * When it was cancelled. Absent on one cancelled by an earlier build, until the send task first
   * sees it. Apart from `cancelledDue`, which is put back when deleting fails.
   */
  cancelledAt?: number;
  /** When the delivery records of a "sent" send are to be deleted; absent once they have been. */
  recordsDue?: number;
  /**
   * The same for a cancelled send. Its own field: an earlier build takes the oldest `recordsDue` and
   * stops there unless it is "sent", so after a rollback this one would hold up all the others.
   */
  cancelledDue?: number;
  /** What the records added up to when they began to be deleted. Names nobody. */
  counts?: Counts;
}

export interface Counts {
  sent: number;
  failed: number;
  unknown: number;
}

/** "sending" left behind means the outcome is not known. */
export interface Delivery {
  campaign: string;
  /** The subscriber's reference, as in the record's id: what their records are found by (person.ts). */
  subscriber: string;
  state: "sending" | "sent" | "failed";
  /** Absent once the person unsubscribes (person.ts); so is `error`. */
  at?: string;
  error?: string;
  /** Cut down to what stops a second copy, and deleted once the send is "sent". */
  cut?: true;
}

const sendsOf = (ctx: PluginContext) => ctx.storage["sends"] as StorageCollection<Send>;

export const sendId = (newsletter: string, post: string) => `${newsletter}.${post}`;

/** The email for one recipient, with their own unsubscribe links in both versions and the headers. */
export async function render(draft: Draft, vault: Vault, subscriber: string) {
  const site = { url: (path: string) => draft.siteUrl + path, pagePath: draft.pagePath };
  const links = (newsletter: string | null) => unsubscribeLinks(vault, site, { subscriber, newsletter });
  const one = await links(draft.newsletter);
  const message = roundupMessage(
    {
      site: draft.site,
      newsletter: draft.newsletterName,
      title: draft.title,
      articleUrl: draft.articleUrl,
      privacyUrl: draft.privacyUrl,
      sender: { name: draft.from.name.trim() || draft.site, postalAddress: draft.postalAddress, contact: draft.contact },
      unsubscribe: [
        { label: draft.newsletterName, url: one.url },
        { label: "all newsletters", url: (await links(null)).url },
      ],
    },
    draft.content,
  );
  return { message, headers: one.headers };
}

export const getSend = (ctx: PluginContext, id: string) => sendsOf(ctx).get(id);

async function countDeliveries(records: DeliveryRecords, campaign: string): Promise<Counts> {
  const count = (state: Delivery["state"]) => records.deliveries.count({ campaign, state });
  const [sent, failed, unknown] = await Promise.all([count("sent"), count("failed"), count("sending")]);
  return { sent, failed, unknown };
}

/** `counts` is null where they cannot be had just now, so that the sends can still be managed. */
export async function recentSends(ctx: PluginContext, records: DeliveryRecords, limit: number, now: number) {
  const { items } = await sendsOf(ctx).query({ orderBy: { approvedAt: "desc" }, limit });
  const settled = await records.settled(now);
  return Promise.all(
    items.map(async ({ id, data }) => {
      let counts = data.counts ?? null;
      // Not counted as none where they are in a database that is not in use.
      if (!counts && settled && (!data.recordsApart || (await records.apart()))) {
        try {
          counts = await countDeliveries(records, id);
        } catch (error) {
          ctx.log.error("newsletter delivery records could not be counted", { error: errorName(error) });
        }
      }
      return { id, send: data, counts };
    }),
  );
}

/** Creates the sending task. It stays: a run with nothing to do is a few queries. */
export async function ensureSendScheduled(ctx: PluginContext): Promise<boolean> {
  try {
    if (!ctx.cron) return false;
    if (!(await ctx.cron.list()).some(({ name }) => name === SEND_TASK)) {
      await ctx.cron.schedule(SEND_TASK, { schedule: SEND_SCHEDULE });
    }
    return true;
  } catch (error) {
    ctx.log.error("newsletter sending could not be scheduled", { error: errorName(error) });
    return false;
  }
}

/** Whether nothing can send this again, so that nothing is lost by deleting its delivery records. */
export const neverRunsAgain = (status: Send["status"]) => status === "sent" || status === "closed";

/** A cancelled send whose 30 days are over, whether or not the task has closed it yet. */
export const isPastApproval = ({ status, cancelledAt }: Send, now: number) =>
  status === "closed" || (status === "cancelled" && cancelledAt !== undefined && now >= cancelledAt + DELIVERY_KEPT_MS);

/** Why a post with this send cannot be approved for its newsletter. Null if it can. */
export function refusalOf(send: Send | null, now: number): string | null {
  if (!send) return null;
  if (isPastApproval(send, now)) {
    return `Its send was cancelled more than ${DELIVERY_KEPT_DAYS} days ago, so this post cannot be sent to this newsletter again.`;
  }
  return send.status === "cancelled" ? null : "This post has already been approved for this newsletter.";
}

/**
 * Records the approval of a draft, to be sent to those subscribed now. Gives why it was not, if this
 * post is already being sent, or has been sent, to this newsletter. A cancelled send can be approved
 * again for 30 days; whoever it reached is not sent it twice.
 */
export async function approve(
  ctx: PluginContext,
  records: DeliveryRecords,
  draft: Draft,
  pictures: LoadedPicture[],
  approvedBy: string | null,
  now: number,
): Promise<string | null> {
  const id = sendId(draft.newsletter, draft.post);
  const current = await sendsOf(ctx).getVersioned(id);
  const refusal = refusalOf(current?.value ?? null, now);
  if (refusal) return refusal;
  /** Deletes what was kept for this approval and no send names. Never throws. */
  const discard = async () => {
    try {
      const held = (await sendsOf(ctx).get(id))?.approved.pictures;
      await dropPictures(ctx, id, unusedBy(pictures, held));
    } catch (error) {
      ctx.log.error("newsletter pictures of a failed approval could not be deleted", { error: errorName(error) });
    }
  };
  const record: Send = {
    status: "sending",
    approved: draft,
    digest: await digestOf(draft),
    approvedAt: new Date(now).toISOString(),
    approvedBy,
    cursor: null,
    leaseUntil: 0,
    stalls: 0,
    failures: 0,
    problem: null,
    // What the cancelled one claimed is still where it was.
    ...(current?.value.recordsApart ? { recordsApart: true as const } : {}),
  };
  let written;
  try {
    // Before the send, so that none is worked without them.
    await keepPictures(ctx, id, pictures);
    written = await sendsOf(ctx).compareAndSet(id, current?.revision ?? null, record);
  } catch (error) {
    await discard();
    throw error;
  }
  // Changed meanwhile: approved by someone else, or closed by the send task.
  if (!written.applied) {
    await discard();
    return refusalOf(await sendsOf(ctx).get(id), now) ?? "The send changed meanwhile. Try again.";
  }
  // Nothing holds the cancelled send's place in the list any more, and it names a subscriber.
  if (current) {
    await records.dropPosition(current.value.cursor);
    // The cancelled one's pictures that this one does not have.
    await dropPictures(ctx, id, unusedBy(current.value.approved.pictures ?? [], pictures));
  }
  return null;
}

/** What a cancelled send is given: 30 days, and no place in the list, as it is never resumed. */
const cancelledNow = (now: number) => ({ cancelledAt: now, cancelledDue: now + DELIVERY_KEPT_MS, cursor: null });

/** Cancels, or resumes a paused send. False if it is not in a state that allows it. */
export async function changeSend(
  ctx: PluginContext,
  records: DeliveryRecords,
  id: string,
  to: "cancelled" | "sending",
  now: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await sendsOf(ctx).getVersioned(id);
    const from = current?.value.status;
    if (!current || !(from === "paused" || (to === "cancelled" && from === "sending"))) return false;
    const written = await sendsOf(ctx).compareAndSet(id, current.revision, {
      ...current.value,
      status: to,
      // A runner still working it loses its write, so its lease has to be given up here.
      leaseUntil: 0,
      stalls: 0,
      failures: 0,
      // `unread` stays with the cursor: whoever could not be read behind it has yet to be tried again.
      problem: null,
      ...(to === "cancelled" ? cancelledNow(now) : {}),
    });
    if (written.applied) {
      // It names a subscriber.
      if (to === "cancelled") await records.dropPosition(current.value.cursor);
      return true;
    }
  }
  return false;
}

/** Whether this subscriber is owed this send: confirmed before it was approved, and still subscribed. */
function isDue(record: SubscriberDocument | null, { approved, approvedAt }: Send): record is Subscriber {
  if (record?.status !== "active") return false;
  const consent = record.subscriptions[approved.newsletter];
  return !!consent && consent.confirmedAt <= approvedAt;
}

/** Who a send goes to, where a contact service holds the list (contact-list.ts). */
export interface Audience {
  /** One page of those owed it. `next` is where the following one starts; null at the end. */
  page(after: string | null, limit: number, send: Send): Promise<{ ids: string[]; next: string | null }>;
  /** The address of one of the page just read, or null if they are no longer owed it. */
  recipient(id: string, send: Send): Promise<string | null>;
}

export interface Batch {
  sent: number;
  failed: number;
}

interface Outcome extends Batch {
  /** The whole page was dealt with. */
  complete: boolean;
  /** Another run that may still be going has a claim on it. */
  held: boolean;
  unread: boolean;
  failures: number;
  pause: boolean;
  problem: string | null;
}

async function sendPage(
  ctx: PluginContext,
  config: SignupConfig,
  id: string,
  send: Send,
  mailer: Extract<Awaited<ReturnType<typeof loadMailer>>, { ok: true }>,
  ids: string[],
  records: DeliveryRecords,
  attachments: EmailAttachment[],
  audience: Audience | null,
): Promise<Outcome> {
  const subscribers = config.store(ctx);
  const { deliveries } = records;
  const outcome: Outcome = {
    sent: 0,
    failed: 0,
    complete: false,
    held: false,
    unread: false,
    failures: send.failures,
    pause: false,
    problem: null,
  };
  const deadline = Date.now() + config.sendBudgetMs;

  for (const subscriber of ids) {
    // After at least one, so that every run makes progress.
    if (outcome.sent + outcome.failed > 0 && Date.now() >= deadline) return outcome;
    const delivery: Delivery = { campaign: id, subscriber, state: "sending", at: new Date(config.now()).toISOString() };
    const key = `${id}/${subscriber}`;
    const claim = await deliveries.compareAndSet(key, null, delivery);
    if (!claim.applied) {
      // A run that has been replaced gives its claim back, so this page has to be looked at again.
      const other = await deliveries.get(key);
      if (!other || (other.state === "sending" && config.now() - Date.parse(other.at ?? "") < LEASE_MS)) outcome.held = true;
      continue;
    }
    /** For an email that certainly did not go. */
    const release = () => deliveries.compareAndDelete(key, claim.revision);

    // Read now, not when the page was listed, so that a cancel or an unsubscribe counts at once.
    let record: SubscriberDocument | null = null;
    let listed: string | null = null;
    let cancelled: boolean;
    try {
      const latest = await sendsOf(ctx).get(id);
      // Cancelled, even if approved again since: this run's copy is no longer the one to send.
      cancelled = latest?.status !== "sending" || latest.approvedAt !== send.approvedAt;
      if (!audience) record = (await subscribers.getVersioned(subscriber))?.value ?? null;
      else if (!cancelled) listed = await audience.recipient(subscriber, send);
    } catch (error) {
      // Nothing has been sent, so this recipient must not be left claimed.
      await release();
      if (!audience) throw error;
      return { ...outcome, problem: `the contact service could not be asked (${errorName(error)})` };
    }
    if (cancelled) {
      await release();
      return outcome;
    }
    // Apart from the send: after an error here nothing has left, so nobody is recorded as failed.
    let email: string;
    if (audience) {
      if (listed === null) {
        await release();
        continue;
      }
      email = listed;
    } else {
      if (!isDue(record, send)) {
        await release();
        continue;
      }
      const vault = mailer.vaults.find(({ keyId }) => keyId === record.keyId);
      if (!vault) {
        await release();
        return { ...outcome, pause: true, problem: "an encryption key that subscribers were stored under is missing" };
      }
      try {
        email = await vault.open(record.email, subscriber);
      } catch (error) {
        ctx.log.error("newsletter subscriber record could not be read", { error: errorName(error) });
        await release();
        // Only this record may be bad, so the others still go.
        outcome.unread = true;
        continue;
      }
    }
    let prepared: Awaited<ReturnType<typeof render>>;
    try {
      prepared = await render(send.approved, mailer.vaults[0]!, subscriber);
    } catch (error) {
      const name = errorName(error);
      ctx.log.error("newsletter email could not be built", { error: name });
      await release();
      return { ...outcome, pause: true, problem: `the email could not be built (${name})` };
    }
    try {
      const attached = attachments.length ? { attachments } : {};
      await mailer.send(email, { ...prepared.message, ...attached, headers: prepared.headers, newsletter: true });
    } catch (error) {
      const name = errorName(error);
      ctx.log.error("newsletter send failed", { error: name });
      // The service refused it for a reason that is not about this recipient, such as sending too fast.
      if ((error as { retryable?: unknown } | null)?.retryable === true) {
        await release();
        return { ...outcome, problem: `the email service is not accepting email just now (${name})` };
      }
      // It may have been accepted, so this recipient is not tried again.
      await deliveries.compareAndSet(key, claim.revision, { ...delivery, state: "failed", error: name });
      outcome.failed++;
      outcome.failures++;
      if (outcome.failures >= PAUSE_AFTER_FAILURES) {
        return { ...outcome, pause: true, problem: `${outcome.failures} emails in a row failed (${name})` };
      }
      continue;
    }
    // Outside the try: if this write fails the email has gone, and the delivery stays "sending".
    await deliveries.compareAndSet(key, claim.revision, { ...delivery, state: "sent" });
    outcome.sent++;
    outcome.failures = 0;
  }
  outcome.complete = !outcome.held;
  return outcome;
}

/**
 * How many claims the run whose lease was left to expire made and never settled. A run that ends,
 * in any way it can act on, gives its lease back.
 */
async function abandonedClaims(records: DeliveryRecords, id: string, leaseUntil: number): Promise<number> {
  const since = new Date(leaseUntil - LEASE_MS).toISOString();
  const { items } = await records.deliveries.query({ where: { campaign: id, state: "sending" }, limit: 100 });
  return items.filter(({ data }) => (data.at ?? "") >= since).length;
}

/** The oldest send that is waiting and not being worked. */
async function nextSend(ctx: PluginContext, now: number): Promise<string | undefined> {
  const { items } = await sendsOf(ctx).query({ where: { status: "sending" }, orderBy: { approvedAt: "asc" }, limit: 20 });
  return items.find(({ data }) => data.leaseUntil <= now)?.id;
}

const finishedNow = (now: number): Partial<Send> => ({
  status: "sent",
  finishedAt: new Date(now).toISOString(),
  recordsDue: now + DELIVERY_KEPT_MS,
});

/** Once a send can never run again, the records cut down while it could are of no more use. */
async function deleteCutRecords(ctx: PluginContext, records: DeliveryRecords, id: string): Promise<void> {
  const { deliveries } = records;
  try {
    let found: number;
    do {
      const { items } = await deliveries.query({ where: { campaign: id, cut: true }, limit: 100 });
      found = items.length;
      if (found) await deliveries.deleteMany(items.map((item) => item.id));
    } while (found === 100);
  } catch (error) {
    // They hold no time, and the send has finished either way.
    ctx.log.error("newsletter delivery records could not be deleted", { error: errorName(error) });
  }
}

/**
 * A send cancelled by an earlier build has no record of when, so its 30 days start when it is first
 * seen here. All its records are still there: nothing deleted them by age. Never throws.
 */
async function timeCancelledSends(ctx: PluginContext, records: DeliveryRecords, now: number): Promise<void> {
  const sends = sendsOf(ctx);
  try {
    const { items } = await sends.query({ where: { status: "cancelled" }, orderBy: { approvedAt: "asc" }, limit: 100 });
    for (const { id } of items.filter(({ data }) => data.cancelledAt === undefined).slice(0, TIMED_PER_RUN)) {
      const current = await sends.getVersioned(id);
      if (current?.value.status !== "cancelled" || current.value.cancelledAt !== undefined) continue;
      const written = await sends.compareAndSet(id, current.revision, { ...current.value, ...cancelledNow(now) });
      if (written.applied) await records.dropPosition(current.value.cursor);
    }
  } catch (error) {
    ctx.log.error("newsletter cancelled sends could not be given a date", { error: errorName(error) });
  }
}

/** Where the sweep is: when it goes on, and from where in the sends. */
interface Sweep {
  due: number;
  cursor?: string;
}

/**
 * Whether every delivery record of this send has been deleted by age. The counts are saved before the
 * first is deleted and the due date is dropped after the last. A send finished by an earlier build has
 * neither.
 */
const recordsDeleted = ({ status, counts, recordsDue, cancelledDue }: Send) =>
  neverRunsAgain(status) && counts !== undefined && recordsDue === undefined && cancelledDue === undefined;

/**
 * A subscriber database restored to before records were deleted brings them back, and their send no
 * longer has a date to delete them by. So the sends whose records are gone are looked through, a page
 * a run, and any record found is deleted; after the last page it rests. Never throws.
 */
async function sweepRecords(ctx: PluginContext, { deliveries }: DeliveryRecords, now: number): Promise<void> {
  const counters = ctx.storage["counters"] as StorageCollection<Sweep>;
  try {
    const current = await counters.getVersioned(SWEEP);
    const { due = 0, cursor } = current?.value ?? {};
    if (due > now) return;
    const save = (value: Sweep) => counters.compareAndSet(SWEEP, current?.revision ?? null, value);
    let page;
    try {
      page = await sendsOf(ctx).query({ orderBy: { approvedAt: "asc" }, limit: SWEEP_SENDS, ...(cursor ? { cursor } : {}) });
    } catch (error) {
      // A place that can no longer be read from must not stop the sweep for good.
      await save({ due: now + EXPIRY_RETRY_MS });
      throw error;
    }
    // Moved on even if what follows fails, so that one page does not hold up the others.
    let next: Sweep = page.hasMore && page.cursor ? { due: now, cursor: page.cursor } : { due: now + SWEEP_REST_MS };
    try {
      const ids = page.items.filter(({ data }) => recordsDeleted(data)).map(({ id }) => id);
      if (!ids.length) return;
      const where = { campaign: { in: ids } };
      // Counted first: a count goes by the campaign index, but a query is read in the order the records
      // were made, so in EmDash's storage one that finds none reads every record there is.
      if (!(await deliveries.count(where))) return;
      const { items } = await deliveries.query({ where, limit: 100 });
      await deliveries.deleteMany(items.map((item) => item.id));
      // There may be more, so the next run looks at the same sends.
      if (items.length === 100) next = { due: now, ...(cursor ? { cursor } : {}) };
    } finally {
      await save(next);
    }
  } catch (error) {
    ctx.log.error("newsletter delivery records that came back could not be deleted", { error: errorName(error) });
  }
}

/**
 * Deletes the delivery records of one send that finished, or was cancelled, long enough ago, a
 * limited number at a time: what is left is taken by later runs. With none due, looks for records
 * that have come back. Never throws.
 */
export async function expireDeliveries(ctx: PluginContext, records: DeliveryRecords, now: number): Promise<void> {
  const sends = sendsOf(ctx);
  const { deliveries } = records;
  await timeCancelledSends(ctx, records, now);
  try {
    const oldest = async (field: "recordsDue" | "cancelledDue") => {
      const { items } = await sends.query({ where: { [field]: { lte: now } }, orderBy: { [field]: "asc" }, limit: 1 });
      return items[0] && { id: items[0].id, field, at: items[0].data[field]! };
    };
    const due = (await Promise.all([oldest("recordsDue"), oldest("cancelledDue")]))
      .filter((found) => !!found)
      .sort((a, b) => a.at - b.at)[0];
    if (!due) return await sweepRecords(ctx, records, now);
    const { id, field } = due;
    const current = await sends.getVersioned(id);
    // Only one finished, or cancelled 30 days ago: any other can still run, and its records are what
    // stop a second copy.
    if (!current || !(current.value.status === "sent" || isPastApproval(current.value, now))) return;
    let { value: send, revision } = current;
    const save = async (changed: Send) => {
      const written = await sends.compareAndSet(id, revision, changed);
      if (written.applied) [send, revision] = [changed, written.revision];
      return written.applied;
    };
    try {
      // They are in the separate database, which is not in use: nothing to count or delete here, and
      // the date is kept for when it is.
      if (send.recordsApart && !(await records.apart())) {
        ctx.log.warn("newsletter delivery records are due in a subscriber database that is not in use");
        await save({ ...send, [field]: now + EXPIRY_RETRY_MS });
        return;
      }
      await records.sweepPositions(now);
      // Before the first is deleted: the counts, so that the Round-up page still says how it went, and
      // for a cancelled send that it can never be approved again. An approval made meanwhile wins,
      // and then nothing is deleted.
      if (!send.counts || send.status === "cancelled") {
        const counts = send.counts ?? (await countDeliveries(records, id));
        const closed = send.status === "cancelled" ? { status: "closed" as const, cursor: null } : {};
        if (!(await save({ ...send, ...closed, counts }))) return;
        // It can never be approved again.
        if (send.status === "closed") await dropPictures(ctx, id, send.approved.pictures);
      }
      for (let page = 0; page < EXPIRY_PAGES; page++) {
        const { items } = await deliveries.query({ where: { campaign: id }, limit: 100 });
        if (items.length) await deliveries.deleteMany(items.map((item) => item.id));
        if (items.length < 100) {
          const { [field]: _, ...done } = send;
          await save(done);
          return;
        }
      }
    } catch (error) {
      // Put back, so that one that keeps failing does not hold up the others.
      await save({ ...send, [field]: now + EXPIRY_RETRY_MS });
      throw error;
    }
  } catch (error) {
    ctx.log.error("newsletter expired delivery records could not be deleted", { error: errorName(error) });
  }
}

/**
 * Sends the next batch of one send: the one named, or else the oldest waiting. Null if there was
 * nothing to do, including when another run has it.
 */
export async function runSend(
  ctx: PluginContext,
  config: SignupConfig,
  only?: string,
  movePages?: number,
): Promise<Batch | null> {
  const now = config.now();
  const id = only ?? (await nextSend(ctx, now));
  if (!id) return null;
  const sends = sendsOf(ctx);
  const waiting = async () => {
    const found = await sends.getVersioned(id);
    return found?.value.status === "sending" && found.value.leaseUntil <= now ? found : null;
  };
  if (!(await waiting())) return null;
  const records = config.records(ctx);
  // Before any claim is looked for or made: one not moved yet would be missed, and the email sent again.
  const settled = await records.settled(now, movePages);
  // Read again, as moving may have written to it.
  const current = await waiting();
  if (!current) return null;
  const stalledFrom = (before: Send, problem: string) => {
    const stalls = before.stalls + 1;
    return { stalls, problem, ...(stalls >= PAUSE_AFTER_STALLS ? { status: "paused" as const } : {}) };
  };
  if (!settled) {
    // Said on the send. Only a move that fails counts towards pausing it: a long one is getting on.
    const changes = records.failure
      ? stalledFrom(current.value, `delivery records could not be moved to the database that holds the list (${records.failure})`)
      : { stalls: 0, problem: "the list or its delivery records are still being moved between databases; sending starts when all are there" };
    await sends.compareAndSet(id, current.revision, { ...current.value, ...changes });
    return { sent: 0, failed: 0 };
  }
  // Before the lease is taken again, so that if this fails it is looked for again.
  let lost: number;
  try {
    lost = current.value.leaseUntil ? await abandonedClaims(records, id, current.value.leaseUntil) : 0;
  } catch (error) {
    const name = errorName(error);
    ctx.log.error("newsletter delivery records could not be read", { error: name });
    // The old lease stays on it, so that the claims are still looked for.
    const problem = `the delivery records could not be read (${name})`;
    await sends.compareAndSet(id, current.revision, { ...current.value, ...stalledFrom(current.value, problem) });
    return { sent: 0, failed: 0 };
  }
  if (lost) {
    const problem =
      `a run stopped part way, leaving ${lost} email(s) that may or may not have gone and will not be tried again. ` +
      "If it happens again, lower sendBatchSize to fit your host's limits. Resume sends the rest";
    ctx.log.error("newsletter send paused, a run stopped part way", { lost });
    const paused = await sends.compareAndSet(id, current.revision, {
      ...current.value,
      status: "paused",
      leaseUntil: 0,
      problem,
      // What that run sent is not known, so the list is gone through again.
      ...(config.atService ? { fresh: true } : {}),
    });
    return paused.applied ? { sent: 0, failed: 0 } : null;
  }
  const send: Send = {
    ...current.value,
    leaseUntil: now + LEASE_MS,
    // Before the first claim is made.
    ...((await records.apart()) ? { recordsApart: true as const } : {}),
  };
  const lease = await sends.compareAndSet(id, current.revision, send);
  if (!lease.applied) return null;
  /** Lost if the send was cancelled meanwhile; the delivery documents still stop repeats. */
  const finish = (changes: Partial<Send>) => sends.compareAndSet(id, lease.revision, { ...send, leaseUntil: 0, ...changes });
  const stalled = (problem: string) => stalledFrom(send, problem);

  const mailer = await loadMailer(ctx, config);
  if (!mailer.ok) {
    ctx.log.error(`newsletter sending stopped, ${mailer.problem}`, mailer.error ? { error: mailer.error } : undefined);
    await finish(stalled(mailer.problem));
    return { sent: 0, failed: 0 };
  }
  const { approved } = send;
  if (
    !mailer.transport.newsletters ||
    mailer.transport.id !== approved.transport ||
    mailer.from.email !== approved.from.email ||
    (mailer.from.name ?? "") !== approved.from.name
  ) {
    await finish({ status: "paused", problem: "the email transport or sender has changed since approval" });
    return { sent: 0, failed: 0 };
  }

  const pictures = approved.pictures ?? [];
  if (pictures.length && !mailer.transport.attachments) {
    await finish({ status: "paused", problem: "the email transport cannot attach the pictures of this email" });
    return { sent: 0, failed: 0 };
  }
  let attachments: EmailAttachment[] | null;
  try {
    attachments = await keptAttachments(ctx, id, pictures);
  } catch (error) {
    const name = errorName(error);
    ctx.log.error("newsletter pictures could not be read", { error: name });
    await finish(stalled(`the pictures could not be read (${name})`));
    return { sent: 0, failed: 0 };
  }
  if (!attachments) {
    await finish({ status: "paused", problem: "a picture of this email is missing. Cancel it and approve it again" });
    return { sent: 0, failed: 0 };
  }

  if (await config.notMoved?.(ctx)) {
    await finish(stalled("the list is still in this site's storage or a separate database, so the contact service is not in use"));
    return { sent: 0, failed: 0 };
  }
  const service = await config.atService?.(ctx);
  const audience =
    service?.audience(mailer.vaults, (address) => applyToAddress(ctx, config, mailer.vaults, address)) ?? null;
  let ids: string[];
  /** Where the page after this one starts; null at the end of the list. */
  let after: string | null;
  try {
    const from = await records.position(send.cursor);
    if (audience) {
      ({ ids, next: after } = await audience.page(from ?? null, config.options.sendBatchSize, send));
    } else {
      const page = await config.store(ctx).query({
        where: { status: "active" },
        limit: config.options.sendBatchSize,
        ...(from ? { cursor: from } : {}),
      });
      // The page only says whom to look at; a subscriber is not due unless they were then too.
      ids = page.items.filter(({ data }) => isDue(data, send)).map((item) => item.id);
      after = page.hasMore ? page.cursor! : null;
    }
  } catch (error) {
    const name = errorName(error);
    ctx.log.error("newsletter subscriber list could not be read", { error: name });
    await finish(stalled(`the subscriber list could not be read (${name})`));
    return { sent: 0, failed: 0 };
  }
  // Whoever the record of unsubscribes and erasures names is taken off first, as the list may have
  // been restored from before. A contact service's are looked at one at a time, by address.
  try {
    if (!audience) await applyTo(ctx, config, ids);
  } catch (error) {
    const name = errorName(error);
    ctx.log.error("newsletter restore record could not be applied", { error: name });
    await finish(stalled(`the record of unsubscribes could not be applied (${name})`));
    return { sent: 0, failed: 0 };
  }
  const outcome = await sendPage(ctx, config, id, send, mailer, ids, records, attachments, audience);
  const progress = outcome.sent + outcome.failed > 0;
  const unread = !!send.unread || outcome.unread;
  const listEnd = outcome.complete && after === null;
  // A contact service's list can change between pages, so it is gone through until nobody is new.
  const again = !!audience && listEnd && (!!send.fresh || progress);
  const done = listEnd && !unread && !again;
  let next = send.cursor;
  if (outcome.complete) {
    try {
      next = await records.savePosition(after);
    } catch (error) {
      // The page is looked at again, where the claims on it stop a second copy.
      outcome.problem = `the place in the list could not be saved (${errorName(error)})`;
    }
  }
  const finished = await finish({
    failures: outcome.failures,
    stalls: 0,
    unread,
    problem: outcome.problem ?? (unread ? "a subscriber's record could not be read; the send will not finish without them" : null),
    ...(!progress && outcome.problem ? stalled(outcome.problem) : {}),
    ...(outcome.pause ? { status: "paused" } : {}),
    cursor: next,
    ...(audience ? { fresh: again ? false : !!send.fresh || progress } : {}),
    ...(done ? finishedNow(config.now()) : {}),
    // Not "sent": whoever could not be read has no claim, so another pass of the list tries them.
    ...(listEnd && unread
      ? {
          status: "paused",
          cursor: null,
          unread: false,
          problem:
            "some subscribers' records could not be read, so they have not been sent it. " +
            "Resume tries them again; Cancel send gives up on them",
        }
      : {}),
  });
  // Whichever of the two the send does not hold.
  const held = finished.applied ? (listEnd && unread ? null : next) : send.cursor;
  for (const saved of new Set([send.cursor, next])) if (saved !== held) await records.dropPosition(saved);
  if (done && finished.applied) {
    await deleteCutRecords(ctx, records, id);
    await dropPictures(ctx, id, approved.pictures);
  }
  return { sent: outcome.sent, failed: outcome.failed };
}

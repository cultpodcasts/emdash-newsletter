/**
 * The admin's Round-up page (EmDash Block Kit): pick a published post, preview the email made from
 * it, send a test, and approve it for sending to subscribers (see send.ts). A test goes to the
 * "Test address" setting and nowhere else. No request can name a recipient.
 *
 * Approval carries the digest of what was previewed, and is refused if the email would now differ.
 */
import type { PluginContext, RouteContext } from "emdash";
import { banner, record, type Block } from "./blocks.js";
import { copyThumbnails } from "./embeds.js";
import { readPictures, type LoadedPicture } from "./pictures.js";
import { hasPoster, renderPortableText } from "./portable-text.js";
import {
  approve,
  changeSend,
  digestOf,
  ensureSendScheduled,
  getSend,
  isPastApproval,
  recentSends,
  refusalOf,
  DELIVERY_KEPT_DAYS,
  render,
  runSend,
  sendId,
  type Draft,
  type Send,
} from "./send.js";
import { chosenTransport, errorName, loadMailer, normaliseEmail, type SignupConfig } from "./signup.js";
import { loadSender } from "./sender.js";
import { openVaults } from "./vault.js";

export const ROUNDUP_PAGE = { path: "/roundup", label: "Round-up" };

/**
 * The subscriber a test email's unsubscribe links name. No record has this id (they are 64 hex
 * characters), so the links open the real page and its buttons change nothing.
 */
const TEST_SUBSCRIBER = "test";
/** Gmail hides the end of a longer HTML email, which is where the unsubscribe links are. */
const CLIPPED_OVER_BYTES = 100_000;
const POSTS_OFFERED = 20;
const SENDS_SHOWN = 5;
const PREVIEW_COLUMNS = 72;

type Toast = { type: "success" | "error"; message: string };
type Response = { blocks: Block[]; toast?: Toast };

/** A reason shown to the admin, or to the agent using an MCP tool. */
export class Refused extends Error {}

const titleOf = (data: Record<string, unknown>) => (typeof data["title"] === "string" ? data["title"].trim() : "");

/**
 * For the preview only, as its code block does not wrap: breaks long lines at spaces, keeping a
 * list's indent and a quote's ">". A word longer than a line, such as a link, stays whole.
 */
function softWrap(value: string): string {
  return value
    .split("\n")
    .map((line) => {
      const lead = /^(?:> |\s*(?:-|\d+\.) |\s*)/.exec(line)![0];
      const indent = lead === "> " ? lead : " ".repeat(lead.length);
      const lines: string[] = [];
      let current = "";
      for (const word of line.slice(lead.length).split(" ")) {
        const start = lines.length ? indent : lead;
        if (current && start.length + current.length + 1 + word.length > PREVIEW_COLUMNS) {
          lines.push(start + current);
          current = word;
        } else current = current ? `${current} ${word}` : word;
      }
      lines.push((lines.length ? indent : lead) + current);
      return lines.join("\n");
    })
    .join("\n");
}

const STATUS: Record<Send["status"], string> = {
  sending: "Sending",
  paused: "Paused",
  cancelled: "Cancelled",
  closed: "Cancelled, cannot be sent again",
  sent: "Finished",
};

const button = (label: string, action: string, value?: unknown, extra: Block = {}): Block => ({
  type: "button",
  action_id: action,
  label,
  ...(value === undefined ? {} : { value }),
  ...extra,
});

/** The latest sends, with what can be done about each. */
async function sendBlocks(ctx: RouteContext, config: SignupConfig): Promise<Block[]> {
  const sends = await recentSends(ctx, config.records(ctx), SENDS_SHOWN, config.now());
  return sends.flatMap(({ id, send, counts }) => {
    const shown = (count: keyof NonNullable<typeof counts>) => (counts ? String(counts[count]) : "Cannot be counted just now");
    const actions = [
      ...(send.status === "sending" ? [button("Send next batch now", "send_batch", { id })] : []),
      ...(send.status === "paused" ? [button("Resume", "resume", { id })] : []),
      ...(send.status === "sending" || send.status === "paused"
        ? [
            button("Cancel send", "cancel", { id }, {
              style: "danger",
              confirm: {
                title: "Cancel this send?",
                text: `Nobody else is sent it. Emails already sent cannot be taken back. The post can be approved again for this newsletter for ${DELIVERY_KEPT_DAYS} days, and after that never.`,
                confirm: "Cancel send",
                deny: "Keep sending",
                style: "danger",
              },
            }),
          ]
        : []),
    ];
    return [
      {
        type: "fields",
        fields: [
          { label: "Post", value: send.approved.title },
          { label: "Newsletter", value: send.approved.newsletterName },
          { label: "Status", value: STATUS[isPastApproval(send, config.now()) ? "closed" : send.status] },
          { label: "Approved", value: `${send.approvedAt.slice(0, 16).replace("T", " ")} UTC` },
          { label: "Sent", value: shown("sent") },
          { label: "Failed, not retried", value: shown("failed") },
          // While a batch is running these may simply not be finished.
          { label: "Outcome not known", value: shown("unknown") },
        ],
      },
      ...(send.problem ? [banner("Send", send.problem)] : []),
      ...(actions.length ? [{ type: "actions", elements: actions }] : []),
    ];
  });
}

/** The latest published posts, which are the ones offered for a newsletter. */
export async function listPosts(ctx: RouteContext, { options }: SignupConfig) {
  const posts = await ctx.content!.list(options.roundupCollection, {
    where: { status: "published" },
    orderBy: { publishedAt: "desc" },
    limit: POSTS_OFFERED,
  });
  return posts.items.map(({ id, data, slug, publishedAt }) => ({
    id,
    title: titleOf(data) || slug || id,
    publishedAt: publishedAt ?? null,
  }));
}

async function chooser(ctx: RouteContext, config: SignupConfig): Promise<Response> {
  const { options } = config;
  const posts = await listPosts(ctx, config);
  const header: Block = { type: "header", text: "Round-up" };
  const sends = await sendBlocks(ctx, config);
  if (!posts.length) {
    return {
      blocks: [header, ...sends, { type: "empty", title: `Nothing published in "${options.roundupCollection}" yet` }],
    };
  }
  const choices = posts.map(({ id, title, publishedAt }) => ({
    value: id,
    label: `${title}${publishedAt ? ` (${publishedAt.slice(0, 10)})` : ""}`,
  }));
  return {
    blocks: [
      header,
      { type: "context", text: "Preview a published post as an email, send yourself a test, then approve it for sending." },
      {
        type: "form",
        fields: [
          { type: "select", action_id: "post", label: "Post", options: choices, initial_value: choices[0]!.value },
          {
            type: "select",
            action_id: "newsletter",
            label: "Newsletter",
            options: options.newsletters.map(({ id, name }) => ({ value: id, label: name })),
            initial_value: options.newsletters[0]!.id,
          },
        ],
        submit: { label: "Preview", action_id: "preview" },
      },
      ...sends,
    ],
  };
}

/** The email for one post and newsletter, apart from each recipient's unsubscribe links. */
async function compose(ctx: RouteContext, config: SignupConfig, choice: Record<string, unknown>) {
  const { options } = config;
  const newsletter = options.newsletters.find(({ id }) => id === choice["newsletter"]);
  const id = choice["post"];
  const post = typeof id === "string" ? await ctx.content!.get(options.roundupCollection, id) : null;
  // Checked again here: only what is already public goes into an email.
  if (!newsletter || !post || post.status !== "published") throw new Refused("Choose a published post and a newsletter.");
  const title = titleOf(post.data);
  if (!title) throw new Refused("The post needs a title, which becomes the subject.");
  const vault = (await openVaults())[0];
  if (!vault || !/^https?:\/\//.test(ctx.site.url)) {
    throw new Refused("Set EMDASH_ENCRYPTION_KEY and the site URL first: unsubscribe links need both.");
  }
  const articleUrl = (await ctx.content!.getPublicUrl?.(options.roundupCollection, post.id)) ?? "";
  const rendering = { url: (path: string) => ctx.url(path), articleUrl };
  const body = post.data[options.roundupField];
  // Nothing is copied for a post that will not be emailed.
  if (!renderPortableText(body, rendering).hasText) {
    throw new Refused(`The post has no text in its "${options.roundupField}" field.`);
  }
  const thumbnails = await copyThumbnails(ctx, body, (embed) => hasPoster(embed, rendering), config.now());
  const shown = renderPortableText(body, { ...rendering, thumbnails }).pictures;
  const { bySource, pictures, linked, problems } = await readPictures(ctx, shown, config.resizePicture);
  const attached = new Map<string, string | null>([...bySource].map(([src, { contentId }]) => [src, contentId]));
  for (const src of linked) attached.set(src, null);
  const content = renderPortableText(body, { ...rendering, thumbnails, attached });

  const { casl, addressForRoundups, sender } = await loadSender(ctx);

  const draft: Draft = {
    post: post.id,
    newsletter: newsletter.id,
    newsletterName: newsletter.name,
    site: ctx.site.name,
    siteUrl: ctx.site.url,
    pagePath: options.pagePath,
    title,
    articleUrl,
    privacyUrl: options.privacyUrl.startsWith("/") ? ctx.url(options.privacyUrl) : options.privacyUrl,
    postalAddress: sender.postalAddress,
    contact: sender.contact,
    from: {
      email: (await ctx.settings.get<string>("fromAddress")) ?? "",
      name: (await ctx.settings.get<string>("fromName")) ?? "",
    },
    transport: (await chosenTransport(ctx, config))?.id ?? "",
    content: { html: content.html, text: content.text },
    pictures: pictures.map(({ content: _, ...picture }) => picture),
  };
  return { casl, addressForRoundups, draft, content, pictures, overflow: linked.size, problems, ...(await render(draft, vault, TEST_SUBSCRIBER)) };
}

const cannotAttach = (transport: string) => `${transport} cannot attach pictures, which this email has.`;

/** The attachments of one email, as a transport takes them. */
const attachmentsOf = (pictures: LoadedPicture[]) =>
  pictures.length
    ? { attachments: pictures.map(({ contentId, filename, contentType, content }) => ({ contentId, filename, contentType, content })) }
    : {};

/** Why this draft cannot be sent to subscribers yet. Empty when it can. */
async function blockers(
  ctx: RouteContext,
  config: SignupConfig,
  draft: Draft,
  { casl, addressForRoundups, problems }: { casl: boolean; addressForRoundups: boolean; problems: string[] },
): Promise<string[]> {
  const reasons = [...problems];
  if (await config.notMoved?.(ctx)) {
    reasons.push("The list is still in this site's storage or a separate database, so the contact service is not in use. See the plugin's README.");
  }
  try {
    await (await config.atService?.(ctx))?.ready();
  } catch {
    reasons.push("The contact service is not set up. Check its settings.");
  }
  const mailer = await loadMailer(ctx, config);
  if (!mailer.ok) reasons.push(`Sending is not set up, ${mailer.problem}.`);
  else if (!mailer.transport.newsletters) {
    reasons.push(`${mailer.transport.name} is not set up for newsletters in this plugin. See its README.`);
  } else if (draft.pictures?.length && !mailer.transport.attachments) {
    reasons.push(cannotAttach(mailer.transport.name));
  }
  if (addressForRoundups && !draft.postalAddress) reasons.push("Add a postal address in the plugin's settings: bulk email must carry one.");
  if (casl && !draft.contact) reasons.push("Add a contact email or web address in the plugin's settings: bulk email must carry one.");
  if (!draft.siteUrl.startsWith("https://")) {
    reasons.push("The site URL is not https, so the email would have no one-click unsubscribe.");
  }
  return reasons;
}

/** The email with what decides whether it can be sent. Counts only. */
export async function previewRoundup(ctx: RouteContext, config: SignupConfig, choice: Record<string, unknown>) {
  const composed = await compose(ctx, config, choice);
  const { draft } = composed;
  const existing = await getSend(ctx, sendId(draft.newsletter, draft.post));
  const now = config.now();
  const refusal = refusalOf(existing, now);
  const approvable = !refusal;
  const past = !!existing && isPastApproval(existing, now);
  return {
    ...composed,
    status: existing?.status ?? null,
    approvable,
    /** Set where a cancelled send's 30 days are over, which is said in place of "already approved". */
    closed: past ? refusal : null,
    // One already sending or sent needs no reason; one closed by age does.
    blockers: approvable ? await blockers(ctx, config, draft, composed) : past ? [refusal] : [],
    ...(await recipientsOf(ctx, config, draft.newsletter)),
  };
}

/**
 * How many a send would go to: every confirmed subscriber, as this site's storage cannot count by
 * newsletter, or with a contact service those of this newsletter it does not block. Null if it does
 * not say just now.
 */
async function recipientsOf(ctx: RouteContext, config: SignupConfig, newsletter: string) {
  const service = await config.atService?.(ctx);
  if (!service) return { recipients: await config.store(ctx).count({ status: "active" }), listedAt: null };
  try {
    const { listed, blocked } = await service.counts(newsletter);
    return { recipients: listed - blocked, listedAt: service.name };
  } catch {
    return { recipients: null, listedAt: service.name };
  }
}

async function preview(ctx: RouteContext, config: SignupConfig, choice: Record<string, unknown>): Promise<Response> {
  const { casl, addressForRoundups, draft, message, headers, content, pictures, overflow, problems, approvable, closed, blockers: reasons, recipients, listedAt } =
    await previewRoundup(ctx, config, choice);
  const { articleUrl, postalAddress, contact } = draft;
  const testAddress = await ctx.settings.get<string>("testAddress");
  const warnings: Block[] = [];
  const { count, withoutAlt } = content.images;
  // Where approving is not on offer, what is wrong with a picture is said here.
  if (!approvable) for (const problem of problems) warnings.push(banner("Pictures", problem));
  if (count > overflow) {
    // The preview below is plain text, so the pictures are said here.
    warnings.push(
      banner(
        "Images",
        `${count - overflow === 1 ? "1 image is" : `${count - overflow} images are`} attached to each email ` +
          `(${Math.ceil(pictures.reduce((total, { size }) => total + size, 0) / 1000)} kB), as they are now: ` +
          "a file deleted or replaced later does not change what is sent." +
          (withoutAlt ? ` Without alt text: ${withoutAlt}.` : ""),
        "default",
      ),
    );
  }
  const resized = pictures.filter((picture) => picture.resized).length;
  if (resized) {
    warnings.push(banner("Smaller copies", `So that they fit in the email, smaller copies are attached for: ${resized}.`, "default"));
  }
  if (overflow) {
    warnings.push(
      banner(
        "Pictures from the website",
        `Too large together to all be attached. Loaded from your website when the email is opened: ${overflow}. ` +
          "Those change or go if the file does.",
      ),
    );
  }
  const { pictured, linked } = content.embeds;
  if (pictured || linked) {
    warnings.push(
      banner(
        "Videos and social posts",
        `Shown as a picture linking to the article: ${pictured}. As a link only, having no picture that can be attached: ${linked}.`,
        "default",
      ),
    );
  }
  if (content.omitted.length) {
    warnings.push(banner("Left out of the email", `These blocks stay on the website only: ${content.omitted.join(", ")}.`));
  }
  if (new TextEncoder().encode(message.html).length > CLIPPED_OVER_BYTES) {
    warnings.push(banner("Long email", "Some mail programs cut off an email this long, hiding the unsubscribe links at its end."));
  }
  if (addressForRoundups && !postalAddress) {
    warnings.push(banner("No postal address", "Add one in the plugin's settings. Bulk email must carry it."));
  }
  if (casl && !contact) {
    warnings.push(banner("No contact", "Add a contact email or web address in the plugin's settings. Bulk email must carry it."));
  }
  if (!headers["List-Unsubscribe"]) {
    warnings.push(banner("No one-click unsubscribe", "The site URL is not https, so the email has no one-click headers."));
  }
  return {
    blocks: [
      { type: "header", text: "Round-up preview" },
      {
        type: "fields",
        fields: [
          { label: "Subject", value: message.subject },
          { label: "Newsletter", value: draft.newsletterName },
          { label: "From", value: draft.from.name ? `${draft.from.name} <${draft.from.email}>` : draft.from.email || "Not set" },
          // Storage cannot count by newsletter.
          {
            label: listedAt
              ? `Listed at ${listedAt} for this newsletter`
              : config.options.newsletters.length > 1
                ? "Confirmed subscribers, all newsletters"
                : "Confirmed subscribers",
            value: recipients === null ? "Cannot be counted just now" : String(recipients),
          },
          { label: "Test goes to", value: testAddress || "Not set: add it in the plugin's settings" },
        ],
      },
      ...warnings,
      ...(approvable
        ? reasons.map((reason) => banner("Cannot be sent to subscribers yet", reason))
        : [
            closed
              ? banner("Cannot be sent again", closed)
              : banner("Already approved", "This post has been approved for this newsletter. See the Round-up page.", "default"),
          ]),
      { type: "context", text: "Below is the plain-text version. To see the HTML version, send a test and open it." },
      { type: "code", code: softWrap(message.text) },
      {
        type: "actions",
        elements: [
          button("Send test email", "send_test", { post: draft.post, newsletter: draft.newsletter }, { style: "primary" }),
          ...(approvable && !reasons.length
            ? [
                button(
                  "Approve and send to subscribers",
                  "approve",
                  { post: draft.post, newsletter: draft.newsletter, digest: await digestOf(draft) },
                  {
                    style: "danger",
                    confirm: {
                      title: "Send to subscribers?",
                      text: `"${message.subject}" will be emailed to everyone subscribed to ${draft.newsletterName}. It cannot be taken back.`,
                      confirm: "Send",
                      deny: "Not yet",
                      style: "danger",
                    },
                  },
                ),
              ]
            : []),
          { type: "button", action_id: "back", label: "Choose another" },
          ...(articleUrl ? [{ type: "link", label: "Open the post", target: { kind: "external", url: articleUrl } }] : []),
        ],
      },
    ],
  };
}

/**
 * To the "Test address" setting and nowhere else; `choice` can name no recipient. `allow` is asked
 * once everything is ready, just before the email goes, and refuses by throwing.
 */
export async function sendTest(
  ctx: RouteContext,
  config: SignupConfig,
  choice: Record<string, unknown>,
  allow?: () => Promise<void>,
): Promise<Toast> {
  const { message, headers, pictures } = await compose(ctx, config, choice);
  const mailer = await loadMailer(ctx, config);
  if (!mailer.ok) throw new Refused(`Cannot send, ${mailer.problem}${mailer.error ? ` (${mailer.error})` : ""}.`);
  if (!mailer.transport.newsletters) {
    throw new Refused(`${mailer.transport.name} is not set up for newsletters in this plugin. See its README.`);
  }
  if (pictures.length && !mailer.transport.attachments) throw new Refused(cannotAttach(mailer.transport.name));
  let testAddress;
  try {
    testAddress = normaliseEmail(await ctx.settings.get("testAddress"));
  } catch {
    throw new Refused("Set a valid test address in the plugin's settings.");
  }
  await allow?.();
  try {
    const test = { ...message, ...attachmentsOf(pictures), subject: `[Test] ${message.subject}` };
    await mailer.send(testAddress, { ...test, headers, newsletter: true });
  } catch (error) {
    ctx.log.error("newsletter test send failed", { error: errorName(error) });
    throw new Refused(`The test could not be sent (${errorName(error)}).`);
  }
  return { type: "success", message: "Test email sent to the test address." };
}

/** Approves exactly what was previewed: the post and settings must still make the same email. */
async function approveSend(ctx: RouteContext, config: SignupConfig, choice: Record<string, unknown>): Promise<Toast> {
  const composed = await compose(ctx, config, choice);
  const { draft } = composed;
  if (choice["digest"] !== (await digestOf(draft))) {
    throw new Refused("The email has changed since that preview. Check this one, then approve it.");
  }
  const [reason] = await blockers(ctx, config, draft, composed);
  if (reason) throw new Refused(reason);
  // Before the send is recorded, so that nothing is approved that will never be picked up.
  const scheduled = await ensureSendScheduled(ctx);
  const refusal = await approve(ctx, config.records(ctx), draft, composed.pictures, ctx.user?.id ?? null, config.now());
  if (refusal) throw new Refused(refusal);
  return scheduled
    ? { type: "success", message: "Approved. Sending runs in batches, every minute." }
    : { type: "error", message: "Approved, but it could not be scheduled. Use Send next batch now." };
}

/** A button about one send. */
async function manageSend(ctx: RouteContext, config: SignupConfig, action: string, id: unknown): Promise<Toast> {
  if (typeof id !== "string" || !id) throw new Refused("Choose a send.");
  if (action === "send_batch") {
    const batch = await runSend(ctx, config, id);
    return batch
      ? { type: "success", message: `Sent ${batch.sent}, failed ${batch.failed}.` }
      : { type: "error", message: "Nothing to do: a batch may already be running." };
  }
  if (action === "resume") await ensureSendScheduled(ctx);
  const to = action === "cancel" ? "cancelled" : "sending";
  if (!(await changeSend(ctx, config.records(ctx), id, to, config.now()))) {
    throw new Refused("That send can no longer be changed.");
  }
  return { type: "success", message: action === "cancel" ? "Send cancelled." : "Sending resumed." };
}

/** A refusal as a toast, over the page it happened on. */
async function outcome(work: () => Promise<Toast>): Promise<Toast> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { type: "error", message: error.message };
  }
}

/** Handles a Block Kit interaction: page_load, form_submit or block_action. */
export async function roundupAdmin(ctx: RouteContext, config: SignupConfig): Promise<Response> {
  const input = record(ctx.input);
  const action = input["action_id"];
  const choice = record(action === "preview" ? input["values"] : input["value"]);
  try {
    if (!ctx.content) throw new Refused("The plugin was not given access to content.");
    if (action === "preview") return await preview(ctx, config, choice);
    if (action === "send_test" || action === "approve") {
      // The preview is shown again, with the outcome.
      const work = action === "approve" ? approveSend : sendTest;
      // In this order: the page has to show what the work did.
      const toast = await outcome(() => work(ctx, config, choice));
      return { ...(await preview(ctx, config, choice)), toast };
    }
    if (action === "send_batch" || action === "resume" || action === "cancel") {
      const toast = await outcome(() => manageSend(ctx, config, action, choice["id"]));
      return { ...(await chooser(ctx, config)), toast };
    }
    return await chooser(ctx, config);
  } catch (error) {
    if (error instanceof Refused) {
      return {
        blocks: [
          banner("Round-up", error.message, "error"),
          { type: "actions", elements: [{ type: "button", action_id: "back", label: "Back" }] },
        ],
      };
    }
    logFailure(ctx, error);
    return { blocks: [banner("Round-up", "Something went wrong. The server log says what kind of error.", "error")] };
  }
}

const logFailure = (ctx: PluginContext, error: unknown) =>
  ctx.log.error("newsletter round-up page failed", { error: errorName(error) });

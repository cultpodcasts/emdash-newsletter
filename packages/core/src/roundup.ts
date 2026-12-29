/**
 * The admin's Round-up page (EmDash Block Kit): pick a published post, preview the email made from
 * it, and send a test. A test goes to the "Test address" setting and nowhere else: nothing in a
 * request can name a recipient, and nothing here reads the subscriber list or sends to it.
 */
import type { PluginContext, RouteContext } from "emdash";
import { renderPortableText } from "./portable-text.js";
import { roundupMessage } from "./roundup-message.js";
import { errorName, loadMailer, normaliseEmail, type SignupConfig } from "./signup.js";
import { unsubscribeLinks } from "./unsubscribe.js";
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
const PREVIEW_COLUMNS = 72;

type Block = Record<string, unknown>;
type Toast = { type: "success" | "error"; message: string };
type Response = { blocks: Block[]; toast?: Toast };

/** A reason shown to the admin. */
class Refused extends Error {}

const record = (value: unknown) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const titleOf = (data: Record<string, unknown>) => (typeof data["title"] === "string" ? data["title"].trim() : "");

const banner = (title: string, description: string, variant: "default" | "alert" | "error" = "alert"): Block => ({
  type: "banner",
  title,
  description,
  variant,
});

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

async function chooser(ctx: RouteContext, { options }: SignupConfig): Promise<Response> {
  const posts = await ctx.content!.list(options.roundupCollection, {
    where: { status: "published" },
    orderBy: { publishedAt: "desc" },
    limit: POSTS_OFFERED,
  });
  const header: Block = { type: "header", text: "Round-up" };
  if (!posts.items.length) {
    return { blocks: [header, { type: "empty", title: `Nothing published in "${options.roundupCollection}" yet` }] };
  }
  const choices = posts.items.map(({ id, data, slug, publishedAt }) => ({
    value: id,
    label: `${titleOf(data) || slug || id}${publishedAt ? ` (${publishedAt.slice(0, 10)})` : ""}`,
  }));
  return {
    blocks: [
      header,
      { type: "context", text: "Preview a published post as an email and send yourself a test. Sending to subscribers is not built yet." },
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
    ],
  };
}

/** The email for one post and newsletter, as it would be sent to the test address. */
async function compose(ctx: RouteContext, { options }: SignupConfig, choice: Record<string, unknown>) {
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
  const content = renderPortableText(post.data[options.roundupField], { url: (path) => ctx.url(path), articleUrl });
  if (!content.hasText) throw new Refused(`The post has no text in its "${options.roundupField}" field.`);

  const site = { url: (path: string) => ctx.url(path), pagePath: options.pagePath };
  const links = (scope: string | null) => unsubscribeLinks(vault, site, { subscriber: TEST_SUBSCRIBER, newsletter: scope });
  const one = await links(newsletter.id);
  const postalAddress = ((await ctx.settings.get<string>("postalAddress")) ?? "").trim();
  const message = roundupMessage(
    {
      site: ctx.site.name,
      newsletter: newsletter.name,
      title,
      articleUrl,
      privacyUrl: options.privacyUrl.startsWith("/") ? ctx.url(options.privacyUrl) : options.privacyUrl,
      postalAddress,
      unsubscribe: [
        { label: newsletter.name, url: one.url },
        { label: "all newsletters", url: (await links(null)).url },
      ],
    },
    content,
  );
  return { message, headers: one.headers, content, newsletter, articleUrl, postalAddress };
}

async function preview(ctx: RouteContext, config: SignupConfig, choice: Record<string, unknown>): Promise<Response> {
  const { message, headers, content, newsletter, articleUrl, postalAddress } = await compose(ctx, config, choice);
  const testAddress = await ctx.settings.get<string>("testAddress");
  const warnings: Block[] = [];
  if (content.omitted.length) {
    warnings.push(banner("Left out of the email", `These blocks stay on the website only: ${content.omitted.join(", ")}.`));
  }
  if (new TextEncoder().encode(message.html).length > CLIPPED_OVER_BYTES) {
    warnings.push(banner("Long email", "Some mail programs cut off an email this long, hiding the unsubscribe links at its end."));
  }
  if (!postalAddress) {
    warnings.push(banner("No postal address", "Add one in the plugin's settings. Bulk email must carry it."));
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
          { label: "Newsletter", value: newsletter.name },
          { label: "Test goes to", value: testAddress || "Not set: add it in the plugin's settings" },
        ],
      },
      ...warnings,
      { type: "context", text: "Below is the plain-text version. To see the HTML version, send a test and open it." },
      { type: "code", code: softWrap(message.text) },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "send_test",
            label: "Send test email",
            style: "primary",
            value: { post: choice["post"], newsletter: newsletter.id },
          },
          { type: "button", action_id: "back", label: "Choose another" },
          ...(articleUrl ? [{ type: "link", label: "Open the post", target: { kind: "external", url: articleUrl } }] : []),
        ],
      },
    ],
  };
}

async function sendTest(ctx: RouteContext, config: SignupConfig, choice: Record<string, unknown>): Promise<Toast> {
  const { message, headers } = await compose(ctx, config, choice);
  const mailer = await loadMailer(ctx, config);
  if (!mailer.ok) throw new Refused(`Cannot send, ${mailer.problem}${mailer.error ? ` (${mailer.error})` : ""}.`);
  if (!mailer.transport.newsletters) {
    throw new Refused(`${mailer.transport.name} is not set up for newsletters in this plugin. See its README.`);
  }
  let testAddress;
  try {
    testAddress = normaliseEmail(await ctx.settings.get("testAddress"));
  } catch {
    throw new Refused("Set a valid test address in the plugin's settings.");
  }
  try {
    await mailer.send(testAddress, { ...message, subject: `[Test] ${message.subject}`, headers, newsletter: true });
  } catch (error) {
    ctx.log.error("newsletter test send failed", { error: errorName(error) });
    throw new Refused(`The test could not be sent (${errorName(error)}).`);
  }
  return { type: "success", message: "Test email sent to the test address." };
}

/** Handles a Block Kit interaction: page_load, form_submit or block_action. */
export async function roundupAdmin(ctx: RouteContext, config: SignupConfig): Promise<Response> {
  const input = record(ctx.input);
  const action = input["action_id"];
  const choice = record(action === "preview" ? input["values"] : input["value"]);
  try {
    if (!ctx.content) throw new Refused("The plugin was not given access to content.");
    if (action === "preview") return await preview(ctx, config, choice);
    if (action === "send_test") {
      // The preview is shown again, with the outcome.
      let toast: Toast;
      try {
        toast = await sendTest(ctx, config, choice);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        toast = { type: "error", message: error.message };
      }
      return { ...(await preview(ctx, config, choice)), toast };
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

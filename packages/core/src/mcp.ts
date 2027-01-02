/**
 * The MCP tools for the weekly round-up: list what can be sent, preview it and send a test. There
 * is deliberately none that approves, sends a batch or resumes a send: that stays in the admin.
 *
 * Every answer holds counts and site content only, never an address or anything about one person,
 * whoever asks. The routes behind the tools are private; a token needs the `admin` scope to call
 * them over HTTP, so one with only this plugin's MCP scope gets the three tools and nothing else.
 */
import { PluginRouteError, type PluginDefinition, type PluginRoute, type RouteContext } from "emdash";
import { z } from "astro/zod";
import { record } from "./blocks.js";
import { hit, type Counters } from "./rate-limit.js";
import { listPosts, previewRoundup, Refused, sendTest } from "./roundup.js";
import { errorName, normaliseEmail, type SignupConfig } from "./signup.js";

const PERMISSION = "plugins:manage";
/** An agent may loop or retry, and every test is a real email through the sending service. */
const TEST_SENDS_PER_HOUR = 10;

const choice = {
  post: z.string().describe("A post id from roundup_prepare."),
  newsletter: z.string().describe("A newsletter id from roundup_prepare."),
};

export const MCP_TOOLS: NonNullable<PluginDefinition["mcp"]> = {
  tools: {
    roundup_prepare: {
      description:
        "Start a newsletter round-up: the latest published posts and the newsletters to choose from, and whether a test address is set. Sends nothing.",
      route: "mcp-prepare",
      input: z.object({}),
    },
    roundup_preview: {
      description:
        "Preview a published post as a newsletter email: subject, sender, plain text, how many images (and how many without alt text), how videos and social posts show, what is left out, and why it cannot be sent yet. Sends nothing; may copy a video's thumbnail into the media library.",
      route: "mcp-preview",
      input: z.object(choice),
    },
    roundup_test_send: {
      description:
        "Email a test of the round-up to the Test address in the plugin's settings, and nowhere else. It does not send to subscribers: only a person can approve that, in the admin.",
      route: "mcp-test-send",
      input: z.object(choice),
    },
  },
};

/** Whether a test has somewhere to go. The address itself is not given out. */
async function testAddressSet(ctx: RouteContext): Promise<boolean> {
  try {
    normaliseEmail(await ctx.settings.get("testAddress"));
    return true;
  } catch {
    return false;
  }
}

export function mcpRoutes(config: SignupConfig): Record<string, PluginRoute> {
  const route = (work: (ctx: RouteContext, input: Record<string, unknown>) => Promise<unknown>): PluginRoute => ({
    permission: PERMISSION,
    methods: ["POST"],
    request: { body: "json", maxBytes: 4096 },
    handler: async (ctx: RouteContext) => {
      try {
        if (!ctx.content) throw new Refused("The plugin was not given access to content.");
        return await work(ctx, record(ctx.input));
      } catch (error) {
        if (error instanceof Refused) throw PluginRouteError.badRequest(error.message);
        // The kind only: a message could hold an address.
        ctx.log.error("newsletter MCP tool failed", { error: errorName(error) });
        throw PluginRouteError.internal("Something went wrong. The server log says what kind of error.");
      }
    },
  });

  return {
    "mcp-prepare": route(async (ctx) => ({
      posts: await listPosts(ctx, config),
      newsletters: config.options.newsletters.map(({ id, name }) => ({ id, name })),
      testAddressSet: await testAddressSet(ctx),
    })),
    "mcp-preview": route(async (ctx, input) => {
      const { draft, message, content, recipients, listedAt, status, blockers } = await previewRoundup(ctx, config, input);
      return {
        subject: message.subject,
        newsletter: draft.newsletterName,
        from: draft.from,
        text: message.text,
        leftOut: content.omitted,
        images: content.images,
        videosAndSocialPosts: content.embeds,
        // Storage cannot count by newsletter.
        ...(listedAt
          ? { listedAtContactServiceForThisNewsletter: recipients }
          : { confirmedSubscribersAllNewsletters: recipients }),
        sendStatus: status,
        cannotSendBecause: blockers,
        testAddressSet: await testAddressSet(ctx),
      };
    }),
    "mcp-test-send": route(async (ctx, input) => {
      await sendTest(ctx, config, input, async () => {
        const counters = ctx.storage["counters"] as Counters;
        if ((await hit(counters, "mcp-test-send", TEST_SENDS_PER_HOUR, config.now())) === "refused") {
          throw new Refused(`This tool sends at most ${TEST_SENDS_PER_HOUR} tests an hour. Try again later.`);
        }
      });
      return { sent: true, to: "the Test address setting" };
    }),
  };
}

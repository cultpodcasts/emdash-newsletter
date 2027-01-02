import {
  definePlugin,
  type PluginContext,
  PluginRouteError,
  pluginResponse,
  type PluginDescriptor,
  type ResolvedPlugin,
  type RouteContext,
  type SettingField,
} from "emdash";
import { resolveOptions, type NewsletterOptions } from "./options.js";
import type { EmailTransport } from "./transport.js";
import { EMAIL_EVENTS_MAX_BYTES, emailEvents } from "./email-events.js";
import { COUNTER_INDEXES } from "./rate-limit.js";
import { atService, contactList, SIGNUP_INDEXES } from "./contact-list.js";
import type { ContactService } from "./contact-service.js";
import { PICTURE_STORAGE, type PictureResizer } from "./pictures.js";
import { THUMBNAIL_HOSTS, THUMBNAIL_STORAGE } from "./embeds.js";
import { roundupAdmin, ROUNDUP_PAGE } from "./roundup.js";
import { MCP_TOOLS, mcpRoutes } from "./mcp.js";
import { suppressionsAdmin, SUPPRESSIONS_PAGE } from "./suppressions.js";
import { CLEANUP_INDEXES, runCleanups } from "./person.js";
import { subscribersAdmin, SUBSCRIBERS_PAGE } from "./subscribers-page.js";
import { DELIVERY_INDEXES, expireDeliveries, runSend, SEND_INDEXES, SEND_TASK } from "./send.js";
import {
  confirm,
  errorName,
  isUsedToken,
  PURGE_TASK,
  signup,
  unsubscribe,
  unsubscribeTarget,
  type SignupConfig,
  isPurgeMinute,
} from "./signup.js";
import { unavailable, type SubscriberProvider } from "./subscriber-provider.js";
import { builtinSubscribers } from "./builtin-subscribers.js";
import { loadSender, senderLine, WITHDRAWAL } from "./sender.js";
import { purgeExpiredSignups, storeFor, SUBSCRIBER_INDEXES } from "./subscribers.js";
import { externalList, siteList, type ExternalSubscriberStore } from "./external-store.js";
import { readListState } from "./move.js";
import { siteRecords } from "./delivery-records.js";
import { openVaults } from "./vault.js";
import { applyTo, applyToAddress, sweepRecord, type RestoreRecord } from "./restore-record.js";
import { currentPolicy, POLICY_INDEXES, policyVersion } from "./privacy-policy.js";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter";
/** Unscoped: it is part of every route URL. */
export const PLUGIN_ID = "emdash-newsletter";
export const VERSION = "0.0.1";
/** Pages of 100 delivery records that one scheduled run moves to a separate database. */
const MOVE_PAGES = 5;

export interface DescriptorOptions extends NewsletterOptions {
  /**
   * Module exporting `createPlugin(options)`. Point this at a file in your site that passes your
   * transports to `createNewsletterPlugin`; the default has none, so it cannot send.
   */
  entrypoint?: string;
}

/** For `emdash({ plugins: [newsletter()] })` in astro.config.mjs. */
export function newsletter({ entrypoint, ...options }: DescriptorOptions = {}): PluginDescriptor<NewsletterOptions> {
  resolveOptions(options); // fails the build, not the first signup
  return {
    id: PLUGIN_ID,
    version: VERSION,
    // EmDash writes this unescaped into an import statement, where a Windows path's backslashes would be lost.
    entrypoint: entrypoint?.replaceAll("\\", "/") ?? PACKAGE_NAME,
    options,
  };
}

/** How many records one scheduled purge run changes at most. */
const PURGE_RECORDS = 10;

export interface PluginDependencies {
  transports?: EmailTransport[];
  /**
   * A database outside the site's own to hold the list, such as from
   * `@cultpodcasts/emdash-newsletter-sql`. Left out, it is the plugin's EmDash storage. It can only
   * be given here, in your site's code: its credentials never pass through options or settings.
   */
  subscriberStore?: ExternalSubscriberStore;
  /**
   * An outside service that holds the list, such as from `@cultpodcasts/emdash-newsletter-brevo`.
   * Your email transport still sends every email. Not with `subscriberStore`, and not in use while
   * this site's storage holds subscribers, as moving them is not built.
   */
  contactService?: ContactService;
  /**
   * A database of its own for the record of unsubscribes and erasures that a restore of the
   * subscriber database needs, such as from `@cultpodcasts/emdash-newsletter-sql`. Never the
   * database that holds the list. Left out, nothing is recorded, and a restore loses what happened
   * since its restore point.
   */
  restoreRecord?: RestoreRecord;
  /**
   * Makes smaller copies of a round-up's pictures where they are too large together to be attached,
   * such as {@link cloudflareImagesResizer} with your Images binding. Left out, those past the limit
   * are linked from your website instead.
   */
  resizePicture?: PictureResizer;
  /** For tests. */
  now?: () => number;
  /** How long to wait for a transport. Defaults to 10 seconds. */
  sendTimeoutMs?: number;
  /** How long one scheduled purge run works before leaving the rest to the next. Defaults to 20 seconds. */
  purgeBudgetMs?: number;
  /** How long one run of a send starts new emails. Defaults to 20 seconds. */
  sendBudgetMs?: number;
}

interface FormEntry {
  name: string;
  value?: unknown;
}

function formValues(input: unknown, name: string): string[] {
  const { entries } = input as { entries: FormEntry[] };
  return entries.filter((e) => e.name === name && typeof e.value === "string").map((e) => e.value as string);
}

/** A provider decided on at its first use. */
function deferred(choose: () => Promise<SubscriberProvider>): SubscriberProvider {
  let found: Promise<SubscriberProvider> | undefined;
  const list = () => (found ??= choose());
  return {
    privacyFacts: { heldIn: "" },
    signup: async (input) => (await list()).signup(input),
    confirm: async (token) => (await list()).confirm(token),
    isUsedToken: async (token) => (await list()).isUsedToken(token),
    unsubscribe: async (subscriber, newsletter) => (await list()).unsubscribe(subscriber, newsletter),
    suppress: async (address, reason) => (await list()).suppress(address, reason),
    suppression: async (address) => (await list()).suppression(address),
    lift: async (address) => (await list()).lift(address),
    list: async (page) => (await list()).list(page),
    counts: async () => (await list()).counts(),
    held: async (address) => (await list()).held(address),
    stored: async (address) => (await list()).stored(address),
    holderOf: async (token) => (await list()).holderOf(token),
    keyIdOf: async (subscriber) => (await list()).keyIdOf(subscriber),
    reapply: async (entry) => (await list()).reapply(entry),
    purge: async (limits) => (await list()).purge(limits),
  };
}

function settingsSchema(transports: EmailTransport[], service?: ContactService): Record<string, SettingField> {
  const schema: Record<string, SettingField> = {};
  if (transports.length) {
    schema["transport"] = {
      type: "select",
      label: "Email transport",
      options: transports.map(({ id, name }) => ({ value: id, label: name })),
    };
  }
  schema["fromAddress"] = { type: "email", label: "From address", description: "An address your email service lets you send from." };
  schema["fromName"] = {
    type: "string",
    label: "From name",
    description: "The name you do business under. Also names the sender on the signup form and in emails; left empty, the site's name is used there.",
  };
  schema["testAddress"] = {
    type: "email",
    label: "Test address",
    description: "Test sends of a newsletter go to this address and nowhere else.",
  };
  schema["casl"] = {
    type: "boolean",
    label: "Meet CASL (Canada's anti-spam law)",
    description:
      "On unless you switch it off. Off, signup needs no postal address or contact and the signup form and signup emails leave out CASL's details: your site then does not meet CASL for Canadian recipients.",
    default: true,
  };
  schema["canSpam"] = {
    type: "boolean",
    label: "Meet CAN-SPAM (US anti-spam law)",
    description:
      "On unless you switch it off. Off, newsletters can be sent without a postal address (unless CASL still needs one): your site then does not meet CAN-SPAM for US recipients.",
    default: true,
  };
  schema["postalAddress"] = {
    type: "string",
    label: "Postal address",
    description: "Printed in newsletters. Needed to send them while CAN-SPAM or CASL is on. With CASL on, also shown on the signup form and signup emails, and needed before anyone can sign up.",
  };
  schema["contactDetails"] = {
    type: "string",
    label: "Contact email or web address",
    description: "Where people can reach the sender. Used and needed only with CASL on.",
  };
  for (const { id, name, settings = {} } of [...transports, ...(service ? [service] : [])]) {
    for (const [key, field] of Object.entries(settings)) {
      schema[`${id}_${key}`] = { ...field, label: `${name}: ${field.label}` };
    }
  }
  return schema;
}

export function createNewsletterPlugin(
  options: NewsletterOptions = {},
  dependencies: PluginDependencies = {},
): ResolvedPlugin {
  const { transports = [], now = Date.now, sendTimeoutMs = 10_000, purgeBudgetMs = 20_000, sendBudgetMs = 20_000 } = dependencies;
  const { subscriberStore, restoreRecord, resizePicture } = dependencies;
  if ("restoreRecord" in dependencies && !restoreRecord) {
    throw new Error("newsletter: restoreRecord was given but is empty");
  }
  // Such as from a missing binding: that must not quietly put subscribers in the site's database.
  if ("subscriberStore" in dependencies && !subscriberStore) {
    throw new Error("newsletter: subscriberStore was given but is empty");
  }
  // An older store package: without this, what is kept about a subscriber would stay in the site's database.
  if (subscriberStore && !subscriberStore.records) {
    throw new Error("newsletter: subscriberStore cannot hold delivery records; upgrade its package");
  }
  const ids = transports.map(({ id }) => id);
  if (ids.some((id) => !/^[a-z0-9-]+$/.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error("newsletter: transport ids must be unique, lower-case letters, digits and hyphens");
  }
  const { contactService } = dependencies;
  if ("contactService" in dependencies && !contactService) {
    throw new Error("newsletter: contactService was given but is empty");
  }
  if (contactService) {
    if (subscriberStore) throw new Error("newsletter: give a contactService or a subscriberStore, not both");
    if (!/^[a-z0-9-]+$/.test(contactService.id) || ids.includes(contactService.id)) {
      throw new Error("newsletter: the contact service's id must be lower-case letters, digits and hyphens, and no transport's");
    }
  }
  const resolved = resolveOptions(options);
  /**
   * Subscribers still in this site's storage, or a list a move took to a separate database, mean that
   * the list is not the service's, and neither is what is known of who is not to be emailed.
   */
  const notMoved = async (ctx: PluginContext) => {
    const state = (await readListState(ctx))?.value;
    if (state && (state.at === "external" || state.move)) return true;
    return !!(await storeFor(ctx).count({ status: "active" }));
  };
  const external = (ctx: PluginContext) => (subscriberStore ? externalList(ctx, subscriberStore) : null);
  const config: SignupConfig = {
    options: resolved,
    transports,
    ...(restoreRecord ? { restoreRecord } : {}),
    ...(resizePicture ? { resizePicture } : {}),
    ...(subscriberStore ? { list: (ctx: PluginContext) => externalList(ctx, subscriberStore) } : {}),
    store: (ctx) => external(ctx)?.records ?? siteList(ctx),
    records: (ctx) => external(ctx)?.deliveryRecords() ?? siteRecords(ctx),
    ...(contactService
      ? {
          notMoved,
          atService: async (ctx: PluginContext) =>
            (await notMoved(ctx)) ? null : atService(ctx, contactService, resolved, sendTimeoutMs, now),
        }
      : {}),
    subscribers: (ctx, request) => {
      if (contactService) {
        return deferred(async () => {
          // Without a usable key, what needs one answers that it is unavailable.
          const vaults = request?.vaults ?? (await openVaults().catch(() => []));
          if (await notMoved(ctx)) {
            // The list is still the one here. It can be left, but not joined. Where it was moved away,
            // siteList answers that it is unavailable.
            const here = builtinSubscribers(siteList(ctx), resolved, { now, ...request, vaults });
            const closed = async (): Promise<never> => {
              throw unavailable();
            };
            return { ...here, signup: closed, confirm: closed };
          }
          return contactList(ctx, contactService, resolved, sendTimeoutMs, {
            now,
            ...request,
            vaults,
            restore: (address) => applyToAddress(ctx, config, vaults, address),
          });
        });
      }
      const outside = external(ctx);
      const list = builtinSubscribers(outside?.records ?? siteList(ctx), resolved, { now, ...request });
      if (!restoreRecord) return list;
      return {
        ...list,
        async signup(input) {
          // A restored list may not know of a bounce or an unsubscribe yet.
          await applyToAddress(ctx, config, request?.vaults ?? [], input.email);
          return list.signup(input);
        },
        async confirm(token) {
          // A link on a restored list may be to something ended since.
          const holder = await list.holderOf(token);
          if (holder) await applyTo(ctx, config, [holder]);
          return list.confirm(token);
        },
      };
    },
    async subscriberFacts(ctx) {
      const { privacyFacts } = builtinSubscribers(storeFor(ctx), resolved, { now });
      if (contactService && !(await notMoved(ctx))) {
        const settings: Record<string, unknown> = {};
        for (const [key, field] of Object.entries(contactService.settings)) {
          // Secrets have no place in a public text.
          if (field.type !== "secret") settings[key] = await ctx.settings.get(`${contactService.id}_${key}`);
        }
        return {
          ...contactService.privacyFacts(settings),
          service: { name: contactService.name, ...resolved.privacy.contactService },
        };
      }
      return (await external(ctx)?.privacyFacts(privacyFacts)) ?? privacyFacts;
    },
    now,
    sendTimeoutMs,
    purgeBudgetMs,
    sendBudgetMs,
  };
  const allowedHosts = [
    ...new Set([
      ...transports.flatMap((transport) => transport.allowedHosts ?? []),
      ...(contactService?.allowedHosts ?? []),
      ...THUMBNAIL_HOSTS,
    ]),
  ];

  /** Plain HTML forms get sent back to the site's page, since plugin routes cannot return HTML. */
  const redirect = (result: string) =>
    pluginResponse({ status: 303, headers: { location: `${config.options.pagePath}?result=${result}` } });
  const redirecting = async (ctx: RouteContext, work: () => Promise<string>) => {
    try {
      return redirect(await work());
    } catch (error) {
      // A form user must get a page, not EmDash's JSON error.
      if (!(error instanceof PluginRouteError)) {
        ctx.log.error("newsletter form request failed", { error: errorName(error) });
        return redirect("unavailable");
      }
      return redirect(error.status === 429 ? "rate-limited" : error.status === 400 ? "invalid-signup" : "unavailable");
    }
  };

  /**
   * The address in an unsubscribe link and in `List-Unsubscribe`. Everything is in the query, so the
   * body is ignored: a mail program's one-click POST (RFC 8058) is answered without a redirect, the
   * page's buttons (`from=page`) are sent back to the page, and opening it changes nothing.
   */
  const unsubscribeRoute = async (ctx: RouteContext) => {
    const query = new URL(ctx.request.url).searchParams;
    const token = query.get("token") ?? "";
    if (ctx.request.method === "GET") {
      const location = `${config.options.pagePath}?unsubscribe=${encodeURIComponent(token)}`;
      return pluginResponse({ status: 303, headers: { location } });
    }
    let result: string;
    let chosen: string | null = null;
    try {
      ({ result, chosen } = await unsubscribe(ctx, config, token, query.get("all") === "1"));
    } catch (error) {
      ctx.log.error("newsletter unsubscribe failed", { error: errorName(error) });
      result = "unsubscribe-failed";
    }
    // The page names what was chosen. A newsletter id is safe in a URL.
    if (query.get("from") === "page") return redirect(chosen ? `${result}&newsletter=${chosen}` : result);
    const status = result === "unsubscribe-failed" ? 503 : result === "invalid-unsubscribe" ? 400 : 200;
    return pluginResponse({ status, headers: { "content-type": "text/plain; charset=utf-8" } });
  };

  return definePlugin({
    id: PLUGIN_ID,
    version: VERSION,
    // Content is only read, to build a newsletter from a published post. The media library is read for
    // the pictures attached to it (pictures.ts), and written, with the network, for copies of the
    // thumbnails of embedded videos and posts (embeds.ts).
    capabilities: ["content:read", "media:write", "media:bytes:read", "network:request"],
    allowedHosts,
    storage: {
      subscribers: { indexes: SUBSCRIBER_INDEXES },
      // Signups waiting to be confirmed with a contact service (contact-list.ts).
      signups: { indexes: SIGNUP_INDEXES },
      counters: { indexes: COUNTER_INDEXES },
      sends: { indexes: SEND_INDEXES },
      deliveries: { indexes: DELIVERY_INDEXES },
      cleanups: { indexes: CLEANUP_INDEXES },
      [THUMBNAIL_STORAGE]: { indexes: [] },
      [PICTURE_STORAGE]: { indexes: [] },
      policies: { indexes: POLICY_INDEXES },
    },
    mcp: MCP_TOOLS,
    admin: { settingsSchema: settingsSchema(transports, contactService), pages: [ROUNDUP_PAGE, SUBSCRIBERS_PAGE, SUPPRESSIONS_PAGE] },
    hooks: {
      cron: {
        // EmDash's default is 5 seconds. A run stops itself well before this.
        timeout: Math.max(purgeBudgetMs, sendBudgetMs + sendTimeoutMs) + 10_000,
        handler: async (event, ctx) => {
          if (event.name === PURGE_TASK) {
            // A host may allow one invocation only about 50 queries (Cloudflare's free plan), so a run
            // changes few records, and fewer when it also had the restore record to apply.
            const most = (await sweepRecord(ctx, config)) ? PURGE_RECORDS / 2 : PURGE_RECORDS;
            const outside = external(ctx);
            // During a move the provider purges both, and the old copy is cut down with it.
            if (outside && !(await readListState(ctx))?.value.move) {
              // Both, whichever is in use: what was never confirmed is deleted on time.
              const limits = { budgetMs: purgeBudgetMs, maxRecords: Math.ceil(most / 2) };
              await purgeExpiredSignups(storeFor(ctx), now(), limits);
              await purgeExpiredSignups(outside.remote, now(), limits);
            } else await config.subscribers(ctx).purge({ budgetMs: purgeBudgetMs, maxRecords: most });
          }
          if (event.name === SEND_TASK) {
            // A move of the list has the run to itself.
            if (await external(ctx)?.moveStep(config.now(), resolved.sendBatchSize)) return;
            const batch = await runSend(ctx, config, undefined, MOVE_PAGES);
            // One kind of work a run, so that none share a host's limits: a batch that sends nothing
            // can still have made many queries.
            if (batch) return;
            // EmDash runs due tasks one after another in one invocation, where the purge would share
            // the host's limits with what follows. A tick that comes late can still bring them together.
            if (isPurgeMinute(config.now())) return;
            const records = config.records(ctx);
            // Nothing else until all are where they belong, or some would be missed.
            if (!(await records.settled(config.now(), MOVE_PAGES))) return;
            if (await runCleanups(ctx, records, config.now())) return;
            if (await sweepRecord(ctx, config)) return;
            await expireDeliveries(ctx, records, config.now());
          }
        },
      },
    },
    routes: {
      // The admin pages (Block Kit). Private: EmDash asks for a signed-in admin and its CSRF header, or an admin token, which gets counts only (caller.ts).
      admin: {
        permission: "plugins:manage",
        methods: ["POST"],
        request: { body: "json", maxBytes: 4096 },
        // Every interaction names the page it is on.
        handler: (ctx: RouteContext) => {
          const page = (ctx.input as { page?: unknown } | null)?.page;
          if (page === SUBSCRIBERS_PAGE.path) return subscribersAdmin(ctx, config);
          return page === SUPPRESSIONS_PAGE.path ? suppressionsAdmin(ctx, config) : roundupAdmin(ctx, config);
        },
      },
      // Behind the MCP tools (mcp.ts). Private, and counts only whoever asks.
      ...mcpRoutes(config),
      signup: {
        public: true,
        methods: ["POST"],
        request: { body: "json", maxBytes: 4096 },
        handler: async (ctx: RouteContext) => {
          const input = (ctx.input ?? {}) as Record<string, unknown>;
          await signup(ctx, config, {
            email: input["email"],
            newsletters: input["newsletters"],
            website: input["website"],
            source: "json",
          });
          return { ok: true };
        },
      },
      "signup-form": {
        public: true,
        methods: ["POST"],
        request: { body: "form-data", maxBytes: 8192 },
        response: "raw",
        handler: (ctx: RouteContext) =>
          redirecting(ctx, async () => {
            await signup(ctx, config, {
              email: formValues(ctx.input, "email")[0],
              newsletters: formValues(ctx.input, "newsletter"),
              website: formValues(ctx.input, "website")[0],
              source: "form",
            });
            return "check-email";
          }),
      },
      // POST only: mail scanners open links, and that must not confirm anything.
      confirm: {
        public: true,
        methods: ["POST"],
        // A link can carry the signup itself.
        request: { body: "form-data", maxBytes: 8192 },
        response: "raw",
        handler: (ctx: RouteContext) =>
          redirecting(ctx, () => confirm(ctx, config, formValues(ctx.input, "token")[0])),
      },
      unsubscribe: {
        public: true,
        methods: ["GET", "POST"],
        // Declared only to bound it; "bytes" accepts any content type, and none at all.
        request: { body: "bytes", maxBytes: 4096 },
        response: "raw",
        handler: unsubscribeRoute,
      },
      // Bounce and complaint reports from the email service, which the transport authenticates.
      "email-events": {
        public: true,
        methods: ["POST"],
        // Any content type: SNS sends JSON as text/plain.
        request: { body: "bytes", maxBytes: EMAIL_EVENTS_MAX_BYTES },
        response: "raw",
        handler: (ctx: RouteContext) => emailEvents(ctx, config),
      },
      // For the unsubscribe page: whether a link is this site's, and the name of the newsletter it, or
      // else `newsletter`, gives. Changes nothing.
      "unsubscribe-info": {
        public: true,
        methods: ["POST"],
        request: { body: "json", maxBytes: 1024 },
        handler: async (ctx: RouteContext) => {
          const input = (ctx.input ?? {}) as Record<string, unknown>;
          const target = await unsubscribeTarget(ctx, input["token"]);
          const asked = target?.newsletter ?? input["newsletter"];
          const name = resolved.newsletters.find(({ id }) => id === asked)?.name;
          const keptBy = (await config.atService?.(ctx))?.name;
          return { valid: target !== null, newsletter: name ?? null, ...(keptBy ? { keptBy } : {}) };
        },
      },
      // The newsletter's part of the site's privacy policy, or with ?version= an earlier one.
      "privacy-policy": {
        public: true,
        methods: ["GET"],
        handler: async (ctx: RouteContext) => {
          const version = new URL(ctx.request.url).searchParams.get("version");
          if (version === null) return currentPolicy(ctx, config);
          const found = await policyVersion(ctx, version);
          if (!found) throw new PluginRouteError("NOT_FOUND", "No such version", 404);
          return found;
        },
      },
      // What the site's signup form shows about who is asking. Unavailable until it can all be said.
      "signup-notice": {
        public: true,
        methods: ["GET"],
        handler: async (ctx: RouteContext) => {
          const { casl, sender, missing } = await loadSender(ctx);
          if (missing.length) throw unavailable();
          // With CASL off there is nothing the form has to say, and the form still shows.
          if (!casl) return { sender: { ...sender, postalAddress: "" }, text: [] };
          return { sender, text: [senderLine(sender), WITHDRAWAL] };
        },
      },
      // For the confirmation page. POST, so that the token stays out of URLs and request logs.
      "token-status": {
        public: true,
        methods: ["POST"],
        request: { body: "json", maxBytes: 8192 },
        handler: async (ctx: RouteContext) => ({
          used: await isUsedToken(ctx, config, ((ctx.input ?? {}) as Record<string, unknown>)["token"]),
        }),
      },
    },
  });
}

/** What EmDash calls for the default entrypoint. */
export const createPlugin = (options: NewsletterOptions = {}): ResolvedPlugin => createNewsletterPlugin(options);

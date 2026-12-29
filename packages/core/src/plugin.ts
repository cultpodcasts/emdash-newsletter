import {
  definePlugin,
  PluginRouteError,
  pluginResponse,
  type PluginDescriptor,
  type ResolvedPlugin,
  type RouteContext,
  type SettingField,
} from "emdash";
import { resolveOptions, type NewsletterOptions } from "./options.js";
import type { EmailTransport } from "./transport.js";
import { COUNTER_INDEXES } from "./rate-limit.js";
import { confirm, errorName, isUsedToken, PURGE_TASK, signup, type SignupConfig } from "./signup.js";
import { builtinSubscribers } from "./builtin-subscribers.js";
import { storeFor, SUBSCRIBER_INDEXES } from "./subscribers.js";

export const PACKAGE_NAME = "@cultpodcasts/emdash-newsletter";
/** Unscoped: it is part of every route URL. */
export const PLUGIN_ID = "emdash-newsletter";
export const VERSION = "0.0.1";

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

export interface PluginDependencies {
  transports?: EmailTransport[];
  /** For tests. */
  now?: () => number;
  /** How long to wait for a transport. Defaults to 10 seconds. */
  sendTimeoutMs?: number;
  /** How long one scheduled purge run works before leaving the rest to the next. Defaults to 20 seconds. */
  purgeBudgetMs?: number;
}

interface FormEntry {
  name: string;
  value?: unknown;
}

function formValues(input: unknown, name: string): string[] {
  const { entries } = input as { entries: FormEntry[] };
  return entries.filter((e) => e.name === name && typeof e.value === "string").map((e) => e.value as string);
}

function settingsSchema(transports: EmailTransport[]): Record<string, SettingField> {
  const schema: Record<string, SettingField> = {};
  if (transports.length) {
    schema["transport"] = {
      type: "select",
      label: "Email transport",
      options: transports.map(({ id, name }) => ({ value: id, label: name })),
    };
  }
  schema["fromAddress"] = { type: "email", label: "From address", description: "An address your email service lets you send from." };
  schema["fromName"] = { type: "string", label: "From name" };
  for (const transport of transports) {
    for (const [key, field] of Object.entries(transport.settings ?? {})) {
      schema[`${transport.id}_${key}`] = { ...field, label: `${transport.name}: ${field.label}` };
    }
  }
  return schema;
}

export function createNewsletterPlugin(
  options: NewsletterOptions = {},
  { transports = [], now = Date.now, sendTimeoutMs = 10_000, purgeBudgetMs = 20_000 }: PluginDependencies = {},
): ResolvedPlugin {
  const ids = transports.map(({ id }) => id);
  if (ids.some((id) => !/^[a-z0-9-]+$/.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error("newsletter: transport ids must be unique, lower-case letters, digits and hyphens");
  }
  const resolved = resolveOptions(options);
  const config: SignupConfig = {
    options: resolved,
    transports,
    subscribers: (ctx, request) => builtinSubscribers(storeFor(ctx), resolved, { now, ...request }),
    now,
    sendTimeoutMs,
    purgeBudgetMs,
  };
  const allowedHosts = [...new Set(transports.flatMap((transport) => transport.allowedHosts ?? []))];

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

  return definePlugin({
    id: PLUGIN_ID,
    version: VERSION,
    capabilities: allowedHosts.length ? ["network:request"] : [],
    allowedHosts,
    storage: {
      subscribers: { indexes: SUBSCRIBER_INDEXES },
      counters: { indexes: COUNTER_INDEXES },
    },
    admin: { settingsSchema: settingsSchema(transports) },
    hooks: {
      cron: {
        // EmDash's default is 5 seconds. A run stops itself well before this.
        timeout: purgeBudgetMs + 10_000,
        handler: async (event, ctx) => {
          if (event.name !== PURGE_TASK) return;
          await config.subscribers(ctx).purge({ budgetMs: purgeBudgetMs });
        },
      },
    },
    routes: {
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
        request: { body: "form-data", maxBytes: 1024 },
        response: "raw",
        handler: (ctx: RouteContext) =>
          redirecting(ctx, () => confirm(ctx, config, formValues(ctx.input, "token")[0])),
      },
      // For the confirmation page. POST, so that the token stays out of URLs and request logs.
      "token-status": {
        public: true,
        methods: ["POST"],
        request: { body: "json", maxBytes: 1024 },
        handler: async (ctx: RouteContext) => ({
          used: await isUsedToken(ctx, config, ((ctx.input ?? {}) as Record<string, unknown>)["token"]),
        }),
      },
    },
  });
}

/** What EmDash calls for the default entrypoint. */
export const createPlugin = (options: NewsletterOptions = {}): ResolvedPlugin => createNewsletterPlugin(options);

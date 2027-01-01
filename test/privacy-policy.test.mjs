// The privacy text written from the settings, through EmDash's PluginManager with an in-memory
// database. Nothing is sent to any service.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNewsletterPlugin, newsletter, PLUGIN_ID } from "@cultpodcasts/emdash-newsletter";
import { newsletterPrivacyPolicy } from "@cultpodcasts/emdash-newsletter/privacy";
import { createFakeTransport } from "@cultpodcasts/emdash-newsletter/testing";
import { postmarkTransport } from "@cultpodcasts/emdash-newsletter-postmark";
import { resendTransport } from "@cultpodcasts/emdash-newsletter-resend";
import { sesTransport } from "@cultpodcasts/emdash-newsletter-ses";
import { PluginManager } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { createSettingsAccess, OptionsRepository } from "emdash/internal/plugins/host";
import { Kysely } from "kysely";

const SITE = "https://news.example.com";

async function site({ options, settings = {}, transports = [sesTransport(), postmarkTransport(), resendTransport()] } = {}) {
  const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const start = async (options) => {
    const plugin = createNewsletterPlugin(options, { transports, now: () => clock.now });
    const manager = new PluginManager({ db });
    manager.register(plugin);
    await manager.activate(PLUGIN_ID);
    const access = createSettingsAccess(new OptionsRepository(db), PLUGIN_ID, plugin.admin.settingsSchema);
    const get = (query = "") =>
      manager.invokeRoute(PLUGIN_ID, "privacy-policy", {
        request: new Request(`${SITE}/_emdash/api/plugins/${PLUGIN_ID}/privacy-policy${query}`),
      });
    const policy = async (query) => {
      const result = await get(query);
      assert.ok(result.success, JSON.stringify(result.error));
      return result.data;
    };
    return { access, get, policy };
  };
  const started = await start(options);
  for (const [key, value] of Object.entries(settings)) await started.access.set(key, value);
  return { ...started, clock, restart: start };
}

const text = ({ sections }) =>
  sections.flatMap(({ heading, blocks }) => [heading, ...blocks.flatMap((b) => b.text ?? b.items)]).join("\n");
const DAY = 24 * 60 * 60 * 1000;

test("the text follows the chosen email service, with its version and last-updated date", async () => {
  const s = await site({ settings: { transport: "ses", ses_region: "eu-west-1", ses_accessKeyId: "AKIDEXAMPLE" } });
  const first = await s.policy();
  assert.match(first.version, /^[a-f0-9]{16}$/);
  assert.equal(first.updatedAt, "2030-01-01T00:00:00.000Z");
  assert.match(text(first), /sent through Amazon SES, .*We send through its eu-west-1 region\./s);
  assert.match(text(first), /We do not track whether you open/);
  assert.match(text(first), /Pictures in our newsletters are loaded from this website/);
  assert.doesNotMatch(text(first), /AKIDEXAMPLE|Postmark|Resend/);

  s.clock.now += DAY;
  assert.deepEqual(await s.policy(), first, "nothing changed, so the date stays");

  await s.access.set("transport", "postmark");
  const second = await s.policy();
  assert.notEqual(second.version, first.version);
  assert.equal(second.updatedAt, "2030-01-02T00:00:00.000Z");
  assert.match(text(second), /sent through Postmark/);
  assert.doesNotMatch(text(second), /Amazon|region/);

  const earlier = await s.policy(`?version=${first.version}`);
  assert.deepEqual(earlier, { version: first.version, createdAt: first.updatedAt, sections: first.sections });

  // Back to an earlier text: the same version, updated when it applied again.
  s.clock.now += DAY;
  await s.access.set("transport", "ses");
  const third = await s.policy();
  assert.equal(third.version, first.version);
  assert.equal(third.updatedAt, "2030-01-03T00:00:00.000Z");
});

test("reports are mentioned only once the setting that checks them is filled in", async () => {
  const s = await site({ settings: { transport: "ses" } });
  assert.doesNotMatch(text(await s.policy()), /tells us/);
  await s.access.set("ses_topicArn", "arn:aws:sns:eu-west-1:123456789012:reports");
  assert.match(text(await s.policy()), /If Amazon SES tells us that your address cannot receive email/);
});

test("a version that was never current is not found", async () => {
  const s = await site();
  for (const version of ["current", "0123456789abcdef", ""]) {
    const result = await s.get(`?version=${version}`);
    assert.equal(result.success, false, version);
    assert.equal(result.status, 404, version);
  }
});

test("what the code cannot know is left out unless the site supplies it", async () => {
  const s = await site({ settings: { transport: "resend" } });
  const bare = text(await s.policy());
  assert.doesNotMatch(bare, /is held in|Backups are kept for|To ask, contact|processes this information|region/);
  // Resend has no per-message switch for tracking.
  assert.doesNotMatch(bare, /We do not track/);
  assert.match(bare, /depends on how our account there is set up/);
  assert.match(bare, /governed by its own terms/);

  const supplied = await s.restart({
    privacy: {
      dataLocation: "Exampleland",
      backupRetention: "30 days",
      contact: "privacy@example.org",
      emailServices: {
        resend: { location: "Otherland", retention: "a week", trackingOff: true },
        ses: { location: "Nowhere" },
      },
    },
  });
  const full = text(await supplied.policy());
  assert.match(full, /That database is held in Exampleland\./);
  assert.match(full, /Backups are kept for 30 days\./);
  assert.match(full, /To ask, contact privacy@example\.org\./);
  assert.match(full, /Resend processes this information in Otherland\./);
  assert.match(full, /keeps its own records of those emails for a week\./);
  assert.match(full, /We do not track whether you open/);
  assert.doesNotMatch(full, /Nowhere|governed by its own terms/);
});

test("with no transport chosen the text names no email service", async () => {
  const s = await site();
  assert.doesNotMatch(text(await s.policy()), /sent through|Amazon|Postmark|Resend|track/);
});

test("a transport of the site's own is named and nothing is claimed for it", async () => {
  const s = await site({ transports: [createFakeTransport()] });
  const all = text(await s.policy());
  assert.match(all, /sent through /);
  assert.doesNotMatch(all, /We do not track|region|If .* tells us/);
});

test("the limits in the text are the configured ones", async () => {
  const s = await site({ options: { confirmHours: 1, newsletters: [{ id: "a", name: "One" }, { id: "b", name: "Two" }] } });
  const all = text(await s.policy());
  assert.match(all, /If you sign up to One and Two,/);
  assert.match(all, /deleted within 7 days\. The confirmation link works for at most 1 hour\./);

  // No link lasts 168 hours: a request is deleted an hour short of 7 days.
  const longest = await site({ options: { confirmHours: 168 } });
  assert.match(text(await longest.policy()), /The confirmation link works for at most 167 hours\./);
});

test("an empty privacy fact fails the build", () => {
  assert.throws(() => newsletter({ privacy: { contact: " " } }), /privacy facts/);
  assert.throws(() => newsletter({ privacy: { emailServices: { ses: { location: 3 } } } }), /privacy facts/);
});

test("a site's page can ask for the sections", async () => {
  const s = await site();
  const handlePublicPluginApiRoute = async (id, method, path, request) => {
    assert.deepEqual([id, method, path], [PLUGIN_ID, "GET", "/privacy-policy"]);
    return s.get(new URL(request.url).search);
  };
  const url = new URL(`${SITE}/privacy-policy`);
  const asked = await newsletterPrivacyPolicy({ emdash: { handlePublicPluginApiRoute } }, url);
  assert.deepEqual(asked, await s.policy());
  assert.equal(await newsletterPrivacyPolicy(undefined, url), null);
});

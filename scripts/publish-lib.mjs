// Publishes every workspace whose version is not yet on GitHub Packages, except any marked private.
import { readFileSync } from "node:fs";

export const REGISTRY = "https://npm.pkg.github.com";
// Core first: the other packages declare it as a peer dependency.
export const PACKAGE_DIRS = ["core", "ses", "postmark", "resend", "sql", "brevo", "kit", "mailchimp"];

// Both flags are needed: an "@cultpodcasts:registry" line in any .npmrc beats a bare
// --registry, and could send the request to another feed, including npmjs.com.
const REGISTRY_ARGS = ["--registry", REGISTRY, `--@cultpodcasts:registry=${REGISTRY}`];

export const viewArgs = (name, version) => ["view", `${name}@${version}`, "version", ...REGISTRY_ARGS];
export const publishArgs = (name) => ["publish", "--workspace", name, ...REGISTRY_ARGS];

/** Prereleases are not supported: the transports' peer range would not accept a prerelease core. */
export const isReleaseVersion = (version) => /^\d+\.\d+\.\d+$/.test(version);

/** "published" or "missing"; throws on anything else (auth, network). */
export function classifyView({ status, stdout, stderr }) {
  if (status === 0) return stdout.trim() ? "published" : "missing";
  if (/\bE404\b/.test(stderr)) return "missing";
  throw new Error(`npm view failed (exit ${status}): ${stderr.trim()}`);
}

export function readManifests() {
  return PACKAGE_DIRS.map((dir) =>
    JSON.parse(readFileSync(new URL(`../packages/${dir}/package.json`, import.meta.url), "utf8")),
  );
}

/**
 * `view` runs npm and returns its { status, stdout, stderr }; `publish` runs npm and throws on failure.
 * Every version is checked first, then `build` runs, before anything is published.
 * Packages marked `private` are left out.
 */
export function publishAll({ manifests, build, view, publish, log = console.log }) {
  const releasable = manifests.filter((manifest) => !manifest.private);
  for (const { name, version } of releasable) {
    if (!isReleaseVersion(version)) {
      throw new Error(`${name}@${version}: only x.y.z versions can be published (no prereleases)`);
    }
  }
  build();
  for (const { name, version } of releasable) {
    if (classifyView(view(viewArgs(name, version))) === "published") {
      log(`skip ${name}@${version}: already published`);
      continue;
    }
    publish(publishArgs(name));
  }
}

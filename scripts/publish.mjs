// Publishes every workspace whose version is not yet on GitHub Packages.
// The registry is passed explicitly so nothing can reach npmjs.com.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const REGISTRY = "https://npm.pkg.github.com";
// Core first: the providers declare it as a peer dependency.
export const PACKAGE_DIRS = ["core", "ses", "postmark", "resend"];

/** "published" or "missing"; throws on anything else (auth, network). */
export function classifyView({ status, stdout, stderr }) {
  if (status === 0) return stdout.trim() ? "published" : "missing";
  if (/\bE404\b/.test(stderr)) return "missing";
  throw new Error(`npm view failed (exit ${status}): ${stderr.trim()}`);
}

function main() {
  // npm sets this to the path of its own CLI; running it through node also works on Windows.
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("run this through npm: npm run publish:github");
  for (const dir of PACKAGE_DIRS) {
    const { name, version } = JSON.parse(readFileSync(`packages/${dir}/package.json`, "utf8"));
    const view = spawnSync(
      process.execPath,
      [npm, "view", `${name}@${version}`, "version", "--registry", REGISTRY],
      { encoding: "utf8" },
    );
    if (classifyView(view) === "published") {
      console.log(`skip ${name}@${version}: already published`);
      continue;
    }
    execFileSync(process.execPath, [npm, "publish", "--workspace", name, "--registry", REGISTRY], {
      stdio: "inherit",
    });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();

// Entry point for "npm run publish:github". It runs unconditionally: an "is this the entry file"
// check can fail through a symlink or Windows junction and exit 0 having published nothing.
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { publishAll, readManifests } from "./publish-lib.mjs";

// npm sets this to the path of its own CLI; running it through node also works on Windows.
const npm = process.env.npm_execpath;
if (!npm) throw new Error("run this through npm: npm run publish:github");
const cwd = fileURLToPath(new URL("..", import.meta.url));

publishAll({
  manifests: readManifests(),
  // Built here because "ignore-scripts=true" in npm config skips the prepack scripts.
  build: () => execFileSync(process.execPath, ["scripts/build.mjs"], { cwd, stdio: "inherit" }),
  view: (args) => spawnSync(process.execPath, [npm, ...args], { cwd, encoding: "utf8" }),
  publish: (args) => execFileSync(process.execPath, [npm, ...args], { cwd, stdio: "inherit" }),
});

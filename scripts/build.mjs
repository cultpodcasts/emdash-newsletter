// Clean build: "node scripts/build.mjs [package dir ...]", all packages by default.
// dist/ is deleted first, so outputs of removed sources are never packed. Each package's
// prepack script runs this for "npm pack" and "npm publish", but npm skips prepack under
// "ignore-scripts=true", so "npm run publish:github" also runs it itself. A direct
// "npm publish" with ignore-scripts set is not covered.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { PACKAGE_DIRS } from "./publish-lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const dirs = process.argv.length > 2 ? process.argv.slice(2) : PACKAGE_DIRS;

for (const dir of dirs) rmSync(`${root}packages/${dir}/dist`, { recursive: true, force: true });

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-b", ...dirs.map((dir) => `packages/${dir}`)], {
  cwd: root,
  stdio: "inherit",
});

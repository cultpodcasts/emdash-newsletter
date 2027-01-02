import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  classifyView,
  isReleaseVersion,
  PACKAGE_DIRS,
  publishAll,
  readManifests,
  REGISTRY,
} from "../scripts/publish-lib.mjs";

test("the publish list covers every package", () => {
  assert.deepEqual([...PACKAGE_DIRS].sort(), readdirSync("packages").sort());
});

for (const dir of PACKAGE_DIRS) {
  const manifest = JSON.parse(readFileSync(`packages/${dir}/package.json`, "utf8"));

  test(`${dir}: publishes to GitHub Packages only, under @cultpodcasts`, () => {
    assert.match(manifest.name, /^@cultpodcasts\//);
    assert.equal(manifest.publishConfig.registry, REGISTRY);
    // Without this, an .npmrc scope mapping redirects a direct "npm publish".
    assert.equal(manifest.publishConfig["@cultpodcasts:registry"], REGISTRY);
    assert.equal(manifest.repository.directory, `packages/${dir}`);
  });

  test(`${dir}: loads by package name after a build`, async () => {
    const mod = await import(manifest.name);
    assert.equal(mod.PACKAGE_NAME, manifest.name);
  });
}

test("classifyView tells published from missing and fails on other errors", () => {
  assert.equal(classifyView({ status: 0, stdout: "0.0.1\n", stderr: "" }), "published");
  assert.equal(classifyView({ status: 0, stdout: "", stderr: "" }), "missing");
  assert.equal(classifyView({ status: 1, stdout: "", stderr: "npm error code E404" }), "missing");
  assert.throws(() => classifyView({ status: 1, stdout: "", stderr: "npm error code E401" }));
});

const [core, ...transports] = readManifests();
const toNumber = (version) => version.split(".").reduce((total, part) => total * 1e6 + Number(part), 0);

test("every package version is a plain release and every transport accepts the core version", () => {
  for (const { version } of [core, ...transports]) assert.ok(isReleaseVersion(version), version);
  for (const { name, peerDependencies } of transports) {
    const range = peerDependencies[core.name];
    const [, min, max] = range.match(/^>=(\d+\.\d+\.\d+) <(\d+\.\d+\.\d+)$/) ?? assert.fail(`${name}: ${range}`);
    assert.ok(toNumber(core.version) >= toNumber(min) && toNumber(core.version) < toNumber(max), name);
  }
});

const fakeNpm = (published) => {
  const calls = [];
  return {
    calls,
    view: (args) => {
      calls.push(args);
      return published.includes(args[1])
        ? { status: 0, stdout: "0.0.1\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "npm error code E404" };
    },
    build: () => calls.push("build"),
    publish: (args) => calls.push(args),
    log: () => {},
  };
};
const manifests = [
  { name: "@cultpodcasts/a", version: "0.0.1" },
  { name: "@cultpodcasts/b", version: "0.0.2" },
];
const registryArgs = ["--registry", REGISTRY, `--@cultpodcasts:registry=${REGISTRY}`];

test("publishAll skips published versions and pins the registry on every npm call", () => {
  const npm = fakeNpm(["@cultpodcasts/a@0.0.1"]);
  publishAll({ manifests, ...npm });
  assert.deepEqual(npm.calls, [
    "build",
    ["view", "@cultpodcasts/a@0.0.1", "version", ...registryArgs],
    ["view", "@cultpodcasts/b@0.0.2", "version", ...registryArgs],
    ["publish", "--workspace", "@cultpodcasts/b", ...registryArgs],
  ]);
});

test("publishAll refuses a prerelease before publishing anything", () => {
  const npm = fakeNpm([]);
  const withPrerelease = [manifests[0], { name: "@cultpodcasts/b", version: "0.0.2-beta.1" }];
  assert.throws(() => publishAll({ manifests: withPrerelease, ...npm }), /no prereleases/);
  assert.deepEqual(npm.calls, []);
});

test("publishAll leaves private packages out", () => {
  const npm = fakeNpm([]);
  publishAll({ manifests: [{ name: "@cultpodcasts/c", version: "0.0.1-wip", private: true }], ...npm });
  assert.deepEqual(npm.calls, ["build"]);
});

test("every package is released", () => {
  assert.deepEqual(
    readManifests().filter((manifest) => !manifest.private).map(({ name }) => name),
    [
      "@cultpodcasts/emdash-newsletter",
      "@cultpodcasts/emdash-newsletter-ses",
      "@cultpodcasts/emdash-newsletter-postmark",
      "@cultpodcasts/emdash-newsletter-resend",
      "@cultpodcasts/emdash-newsletter-sql",
      "@cultpodcasts/emdash-newsletter-brevo",
    ],
  );
});

test("every package ships the repo's MIT licence", () => {
  const licence = readFileSync("LICENSE", "utf8");
  for (const dir of PACKAGE_DIRS) {
    assert.equal(readFileSync(`packages/${dir}/LICENSE`, "utf8"), licence);
    assert.equal(JSON.parse(readFileSync(`packages/${dir}/package.json`, "utf8")).license, "MIT");
  }
});

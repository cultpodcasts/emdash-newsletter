import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { classifyView, PACKAGE_DIRS, REGISTRY } from "../scripts/publish.mjs";

test("the publish list covers every package", () => {
  assert.deepEqual([...PACKAGE_DIRS].sort(), readdirSync("packages").sort());
});

for (const dir of PACKAGE_DIRS) {
  const manifest = JSON.parse(readFileSync(`packages/${dir}/package.json`, "utf8"));

  test(`${dir}: publishes to GitHub Packages only, under @cultpodcasts`, () => {
    assert.match(manifest.name, /^@cultpodcasts\//);
    assert.equal(manifest.publishConfig.registry, REGISTRY);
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

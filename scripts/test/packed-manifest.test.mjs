// scripts/packed-manifest.mjs: which dependency values still name a workspace
// protocol after `pnpm pack`, and which fields the check reads.
import assert from "node:assert/strict";
import test from "node:test";
import { protocolLeaks } from "../packed-manifest.mjs";

test("a fully rewritten manifest has no leak", () => {
  assert.deepEqual(protocolLeaks({
    dependencies: { "@earendil-works/pi-ai": "1.8.0" },
    peerDependencies: { "@anysearch-cli/embedding": "0.2.0" },
    devDependencies: { typescript: "5.6.2" },
  }), []);
});

test("a catalog: value left in dependencies is named with its field", () => {
  assert.deepEqual(protocolLeaks({
    dependencies: { "@earendil-works/pi-ai": "catalog:" },
  }), [
    "dependencies.@earendil-works/pi-ai still catalog: (catalog:) — pnpm pack must replace it with the catalog version",
  ]);
});

test("a workspace: value in a peer field is caught too", () => {
  assert.deepEqual(protocolLeaks({
    peerDependencies: { "@anysearch-cli/embedding": "workspace:*" },
  }), [
    "peerDependencies.@anysearch-cli/embedding still workspace: (workspace:*) — publish via pnpm pack tarball, not npm publish dir",
  ]);
});

test("both protocols in one manifest produce one line each", () => {
  const problems = protocolLeaks({
    dependencies: { "@earendil-works/pi-ai": "catalog:" },
    devDependencies: { "@anysearch-cli/kernel": "workspace:*" },
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /still catalog:/);
  assert.match(problems[1], /still workspace:/);
});

test("non-dependency fields are not read", () => {
  assert.deepEqual(protocolLeaks({
    scripts: { test: "catalog:" },
    bundledDependencies: ["workspace:*"],
    dependencies: null,
  }), []);
});

// scripts/entry-targets.mjs: which paths the step-5 tarball gate must find.
// The shapes below are the packed manifests this repo actually produces; the
// point is that a source-only export never turns into a false red, while every
// shipped build entry does turn into a checked path.
import assert from "node:assert/strict";
import test from "node:test";
import { entryTargetsOf } from "../entry-targets.mjs";

test("cli/mcp shape: exports entry and its .d.ts are collected", () => {
  const pkg = {
    types: "./dist/index.d.ts",
    exports: { ".": "./dist/index.js", "./server": "./dist/index.js" },
  };
  assert.deepEqual(entryTargetsOf(pkg), ["./dist/index.d.ts", "./dist/index.js"]);
});

test("plugin shape: nested dist defaults collected, src type pointers skipped", () => {
  const pkg = {
    main: "./dist/index.cjs",
    exports: {
      ".": { types: "./src/index.ts", default: "./dist/index.cjs" },
      "./hooks/core": { types: "./src/hooks/core.ts", default: "./dist/hooks/core.cjs" },
    },
  };
  assert.deepEqual(entryTargetsOf(pkg), ["./dist/index.cjs", "./dist/hooks/core.cjs"]);
});

test("source-only package contributes no build entry to check", () => {
  const pkg = { exports: { ".": "./src/index.ts", "./limits": "./src/limits.ts" } };
  assert.deepEqual(entryTargetsOf(pkg), []);
});

test("root-level exported asset is still checked", () => {
  const pkg = { exports: { "./cordis.patch.yml": "./cordis.patch.yml" } };
  assert.deepEqual(entryTargetsOf(pkg), ["./cordis.patch.yml"]);
});

test("a missing manifest declares nothing", () => {
  assert.deepEqual(entryTargetsOf({}), []);
});

// scripts/entry-targets.mjs: which paths the step-5 tarball gate must find.
// The shapes below are the packed manifests this repo actually produces; the
// point is that a source-only export never turns into a false red, while every
// shipped entry (including bin) does turn into a checked path.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { entryTargetsOf, targetProblem } from "../entry-targets.mjs";

test("cli/mcp shape: exports entry and its .d.ts are collected", () => {
  const pkg = {
    types: "./dist/index.d.ts",
    exports: { ".": "./dist/index.js" },
  };
  assert.deepEqual(entryTargetsOf(pkg), [
    { field: "types", target: "./dist/index.d.ts" },
    { field: "exports", target: "./dist/index.js" },
  ]);
});

test("duplicate export targets are collected once", () => {
  const pkg = {
    types: "./dist/index.d.ts",
    exports: { ".": "./dist/index.js", "./server": "./dist/index.js" },
  };
  assert.deepEqual(entryTargetsOf(pkg), [
    { field: "types", target: "./dist/index.d.ts" },
    { field: "exports", target: "./dist/index.js" },
  ]);
});

test("the real mcp manifest has no stale ./server pointer to the dispatcher entry", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../apps/mcp/package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["."], "./dist/index.js");
  const serverTarget = pkg.exports["./server"];
  if (serverTarget !== undefined) {
    assert.notEqual(serverTarget, "./dist/index.js", "./server must name a real server module or be removed");
    assert.match(serverTarget, /^\.\/dist\/.+\.js$/);
    const source = new URL(
      "../../apps/mcp/src/" + serverTarget.slice("./dist/".length).replace(/\.js$/, ".ts"),
      import.meta.url,
    );
    assert.ok(existsSync(source), "./server target has no matching source module: " + serverTarget);
  }
});

test("plugin shape: nested dist defaults collected, src type pointers skipped", () => {
  const pkg = {
    main: "./dist/index.cjs",
    exports: {
      ".": { types: "./src/index.ts", default: "./dist/index.cjs" },
      "./hooks/core": { types: "./src/hooks/core.ts", default: "./dist/hooks/core.cjs" },
    },
  };
  assert.deepEqual(entryTargetsOf(pkg), [
    { field: "main", target: "./dist/index.cjs" },
    { field: "exports", target: "./dist/index.cjs" },
    { field: "exports", target: "./dist/hooks/core.cjs" },
  ]);
});

test("source-only package contributes no build entry to check", () => {
  const pkg = { exports: { ".": "./src/index.ts", "./limits": "./src/limits.ts" } };
  assert.deepEqual(entryTargetsOf(pkg), []);
});

test("root-level exported asset is still checked", () => {
  const pkg = { exports: { "./cordis.patch.yml": "./cordis.patch.yml" } };
  assert.deepEqual(entryTargetsOf(pkg), [{ field: "exports", target: "./cordis.patch.yml" }]);
});

test("bin map without ./ prefix is collected", () => {
  const pkg = { bin: { ans: "bin/ans.cjs", "ans-mcp": "dist/index.js" } };
  assert.deepEqual(entryTargetsOf(pkg), [
    { field: "bin", target: "bin/ans.cjs" },
    { field: "bin", target: "dist/index.js" },
  ]);
});

test("bin given as a bare string is collected", () => {
  assert.deepEqual(entryTargetsOf({ bin: "bin/ans.cjs" }), [{ field: "bin", target: "bin/ans.cjs" }]);
});

test("bin under src is still collected, unlike a source type pointer", () => {
  assert.deepEqual(entryTargetsOf({ bin: { ans: "./src/ans.ts" } }), [{ field: "bin", target: "./src/ans.ts" }]);
});

test("mcp shape: bare bin and its dist export are both collected", () => {
  const pkg = { types: "./dist/index.d.ts", exports: { ".": "./dist/index.js" }, bin: { "ans-mcp": "dist/index.js" } };
  assert.deepEqual(entryTargetsOf(pkg), [
    { field: "types", target: "./dist/index.d.ts" },
    { field: "exports", target: "./dist/index.js" },
    { field: "bin", target: "dist/index.js" },
  ]);
});

test("empty declared targets keep their field instead of collapsing", () => {
  assert.deepEqual(entryTargetsOf({ main: "", bin: { ans: "" } }), [
    { field: "main", target: "" },
    { field: "bin", target: "" },
  ]);
});

test("a missing manifest declares nothing", () => {
  assert.deepEqual(entryTargetsOf({}), []);
});

test("targets that escape the tarball are rejected", () => {
  assert.equal(targetProblem(""), "target is empty");
  assert.equal(targetProblem("../outside.js"), "target escapes the tarball");
  assert.equal(targetProblem("dist/../../outside.js"), "target escapes the tarball");
  assert.equal(targetProblem("/abs/index.js"), "target is absolute");
  assert.equal(targetProblem("C:\\abs\\index.js"), "target is absolute");
  for (const good of ["./dist/index.js", "bin/ans.cjs", "lib/index.js", "cordis.patch.yml"]) {
    assert.equal(targetProblem(good), "", good);
  }
});

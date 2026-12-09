import test from "node:test";
import assert from "node:assert/strict";
import { stripComments } from "../strip-comments.mjs";

test("strips trailing line comments and keeps the code", () => {
  assert.equal(stripComments("const a = 1; // note\nconst b = 2;"), "const a = 1; \nconst b = 2;");
});

test("strips block comments but keeps their line breaks", () => {
  assert.equal(stripComments("a /* one\ntwo */ b"), "a \n b");
});

test("keeps // inside string literals", () => {
  assert.equal(stripComments("const u = 'http://127.0.0.1'; // note"), "const u = 'http://127.0.0.1'; ");
});

test("keeps quotes inside a regex literal from opening a string", () => {
  assert.equal(stripComments("const r = /a'b/; // note"), "const r = /a'b/; ");
});

test("keeps // inside a regex literal from opening a comment", () => {
  assert.equal(stripComments("const r = /a\\/\\/b/; // note"), "const r = /a\\/\\/b/; ");
});

test("does not enter regex state for division", () => {
  assert.equal(stripComments("const a = b / c; // note"), "const a = b / c; ");
});

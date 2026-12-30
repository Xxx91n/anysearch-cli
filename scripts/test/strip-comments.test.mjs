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

test("treats a regex literal after a keyword as regex, not division", () => {
  assert.equal(stripComments("return /a\\/\\/b/; // note"), "return /a\\/\\/b/; ");
});

test("treats a property named like a keyword as division", () => {
  assert.equal(stripComments("const a = obj.return / 2; // note"), "const a = obj.return / 2; ");
});

test("maskRegex hides regex bodies from brace scanners", () => {
  const out = stripComments('const r = /}/; const q = /"/; // note', { maskRegex: true });
  assert.equal(out.includes("}"), false);
  assert.equal(out.includes('"'), false);
  assert.equal(out.includes("//"), false);
});

test("maskRegex keeps same-line regex, division and comment boundaries", () => {
  const out = stripComments('const a = /}/; const b = /\\//; const c = a / 2; // note', { maskRegex: true });
  assert.equal(out.includes("}"), false);
  assert.match(out, /const a = \/ {2};/);
  assert.match(out, /const b = \/ {3};/);
  assert.match(out, /const c = a \/ 2;/);
  assert.equal(out.includes("// note"), false);
  assert.equal(out.split("\n").length, 1);
});

test("maskRegex exits regex state at a newline", () => {
  const out = stripComments("const a = /[\n/;\nconst b = 1; // note", { maskRegex: true });
  assert.match(out, /const b = 1;/);
  assert.equal(out.includes("// note"), false);
  assert.equal(out.split("\n").length, 3);
});

test("regex newline exit forgets the previous token", () => {
  const out = stripComments("return /a\n/}/; // note", { maskRegex: true });
  assert.equal(out.includes("}"), false);
  assert.equal(out.includes("// note"), false);
});

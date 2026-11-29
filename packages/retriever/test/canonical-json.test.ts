// The one key-sorting JSON serialisation the digests share: the fusion registry
// hash, the attribution fingerprints and the looks ledger. It moved out of the
// registry so a caller that only needs the serialisation does not pull the whole
// registry in; these cases pin the output and the leaf-ness here.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { canonicalize } from "../src/canonical-json";

test("object keys are sorted at every depth", () => {
  assert.equal(canonicalize({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalize({ z: { y: 1, x: 2 } }), '{"z":{"x":2,"y":1}}');
});

test("arrays keep their order and scalars keep their JSON form", () => {
  assert.equal(canonicalize([3, 1, 2]), "[3,1,2]");
  assert.equal(canonicalize({ a: [1, { d: 4, c: 3 }] }), '{"a":[1,{"c":3,"d":4}]}');
  assert.equal(canonicalize("x"), '"x"');
  assert.equal(canonicalize(null), "null");
  assert.equal(canonicalize(true), "true");
});

test("key order in the input does not change the output", () => {
  assert.equal(canonicalize({ a: 1, b: 2 }), canonicalize({ b: 2, a: 1 }));
});

test("a value with no JSON form is refused, not stringified away", () => {
  for (const bad of [undefined, () => 1, Symbol("x")]) assert.throws(() => canonicalize(bad), /has no JSON form/);
  assert.throws(() => canonicalize({ a: undefined }), /has no JSON form/);
});

// Two callers hash the result and compare it across runs, so the leaf must not
// start importing anything: a dependency here would land in their graph too.
test("the leaf imports nothing", () => {
  const source = readFileSync(new URL("../src/canonical-json.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*(?:import|export)\b.*\bfrom\b/m);
  assert.doesNotMatch(source, /\brequire\(/);
});

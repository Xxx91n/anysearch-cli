// containsInvisible is the single answer to "does this text carry anything
// sanitizeText is meant to strip" — the eval probes and sanitizeRetrieved both
// read it. It runs many times per process, so the regex behind it must not keep
// state between calls.
// Run: npx tsx packages/retriever/test/content-trust-invisible.test.ts
import { containsInvisible, sanitizeText } from "../src/content-trust";

let passed = 0;
let failed = 0;
function assert(label: string, cond: boolean) {
  if (cond) { passed++; } else { failed++; console.error("FAIL: " + label); }
}

assert("zero-width space counts", containsInvisible("a\u200Bb"));
assert("bidi control counts", containsInvisible("a\u202Eb"));
assert("unicode tag character counts", containsInvisible("a\u{E0041}b"));
assert("plain text does not count", !containsInvisible("plain text"));

// A /g regex would carry lastIndex from one call into the next and answer false
// on the second look at the same short string.
assert("three calls in a row agree", containsInvisible("\u200B") && containsInvisible("\u200B") && containsInvisible("\u200B"));

assert("stripping leaves nothing invisible behind",
  !containsInvisible(sanitizeText("a\u200B\u{E0041}\u202Eb")));

console.log("content-trust invisible tests: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);

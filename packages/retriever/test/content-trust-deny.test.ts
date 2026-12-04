// golden: deny is a first-class channel — checked first, beats any allow.
// The three states are asserted as decideUrlPolicy returns them. Two things this
// file used to assert are gone with the label: "deny 压 user 标签" and "user
// 标签放行". Neither is a property of the verdict any more — the label only ever
// mattered at the caller, which waives an "ask" for a host the user wrote and
// never a "deny". That caller rule lives in packages/kernel/src/pi-runtime.ts;
// its deny half is pinned by pi-session-sdk C3d, its waive half has no test yet
// (it had none before this change either).
// Run: npx tsx packages/retriever/test/content-trust-deny.test.ts
import { decideUrlPolicy } from "../src/content-trust";

let passed = 0;
let failed = 0;
function assert(label: string, cond: boolean) {
  if (cond) { passed++; } else { failed++; console.error("FAIL: " + label); }
}

assert("allow match allows (no deny)", decideUrlPolicy("https://a.com/x", ["a.com"]) === "allow");
assert("allow matches a subdomain suffix", decideUrlPolicy("https://deep.a.com/", ["a.com"]) === "allow");
assert("deny overrides allow match", decideUrlPolicy("https://a.com/x", ["a.com"], ["a.com"]) === "deny");
assert("deny overrides allow on subdomain suffix match",
  decideUrlPolicy("https://deep.a.com/", ["a.com"], ["deep.a.com"]) === "deny");
assert("deny verdict is terminal (no HITL escalation)", decideUrlPolicy("https://evil.com/", [], ["evil.com"]) === "deny");
assert("deny also matches a URL host with a trailing dot",
  decideUrlPolicy("https://evil.com./x", [], ["evil.com"]) === "deny");
assert("unrelated deny entry does not leak: allow still wins",
  decideUrlPolicy("https://good.com/", ["good.com"], ["evil.com"]) === "allow");
assert("no allow match asks the human", decideUrlPolicy("https://unknown.com/", ["good.com"], ["evil.com"]) === "ask");
assert("unparseable URL is rejected, not asked", decideUrlPolicy("not-a-url", ["x.com"], ["x.com"]) === "invalid");
assert("empty URL is rejected", decideUrlPolicy("", ["x.com"]) === "invalid");
{ // An empty allow list is no domain cap (nobody declared one), not a question for every host.
  assert("empty allow list allows without asking", decideUrlPolicy("https://x.com/", []) === "allow");
  // #755 decided this for every gate, retrieved content included: with a deny list
  // and no allow list, a host the deny list does not name is allowed, not asked.
  assert("empty allow + a deny list allows a host the deny list does not name",
    decideUrlPolicy("https://x.com/", [], ["evil.com"]) === "allow");
}

console.log("content-trust deny tests: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);

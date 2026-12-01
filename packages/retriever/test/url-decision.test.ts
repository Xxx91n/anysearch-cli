// One table for the rule every gate reads: which hosts a text names, what one
// list entry covers, and what the policy answers.
//
// The gates themselves are tested next to their own return shapes (hook
// decisions, kernel blocks); this is the table they all bottom out in, so a
// change here shows up as one failing row instead of three surprising gates.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideHost,
  hostCandidates,
  hostFieldCandidates,
  hostMatchesEntry,
  type HostCandidate,
} from "../src/url-decision";

const candidate = (host: string, from: HostCandidate["from"] = "bare"): HostCandidate => ({
  host,
  raw: from === "scheme" ? "https://" + host + "/x" : host,
  from,
});

test("an entry covers the host itself and its subdomains, never its parent", () => {
  assert.equal(hostMatchesEntry("example.com", "example.com"), true);
  assert.equal(hostMatchesEntry("example.com", "a.example.com"), true);
  assert.equal(hostMatchesEntry("example.com", "a.b.example.com"), true);
  assert.equal(hostMatchesEntry("a.example.com", "example.com"), false);
});

test("case, a leading dot and a trailing dot in an entry all name the same site", () => {
  assert.equal(hostMatchesEntry("EXAMPLE.COM", "example.com"), true);
  assert.equal(hostMatchesEntry(".example.com", "example.com"), true);
  assert.equal(hostMatchesEntry("example.com.", "example.com"), true);
  assert.equal(hostMatchesEntry("  example.com  ", "example.com"), true);
  assert.equal(hostMatchesEntry("", "example.com"), false);
});

test("deny beats allow, and it beats it on subdomains too", () => {
  const policy = { allow: ["example.com"], deny: ["bad.example.com"] };
  assert.equal(decideHost(candidate("example.com"), policy), "allow");
  assert.equal(decideHost(candidate("bad.example.com"), policy), "deny");
  assert.equal(decideHost(candidate("x.bad.example.com"), policy), "deny");
});

test("a non-empty allow list answers ask when nothing matches", () => {
  assert.equal(decideHost(candidate("other.com"), { allow: ["example.com"], deny: [] }), "ask");
});

test("an empty allow list is no domain cap; deny still applies", () => {
  assert.equal(decideHost(candidate("anything.com"), { allow: [], deny: [] }), "allow");
  assert.equal(decideHost(candidate("bad.com"), { allow: [], deny: ["bad.com"] }), "deny");
});

test("every host in a text is reported once, with where it was read from", () => {
  const found = hostCandidates("看 https://Example.COM/a 和 example.com/b，还有 site:other.org");
  assert.deepEqual(found, [
    { host: "example.com", raw: "https://Example.COM/a", from: "scheme" },
    { host: "other.org", raw: "other.org", from: "bare" },
  ]);
});

test("the verdict does not depend on where the host was read from", () => {
  const policy = { allow: ["example.com"], deny: ["bad.example.com"] };
  for (const from of ["scheme", "bare", "field"] as const) {
    assert.equal(decideHost(candidate("example.com", from), policy), "allow", from);
    assert.equal(decideHost(candidate("bad.example.com", from), policy), "deny", from);
    assert.equal(decideHost(candidate("other.com", from), policy), "ask", from);
  }
  // Only a structured tool field can say `field`; text alone never does.
  assert.equal(hostCandidates("https://example.com/x 和 example.org").some((c) => c.from === "field"), false);
});

test("an unknown scheme does not smuggle its host past the list", () => {
  // Only the schemes this gate leaves out (`ftp:`, `mailto:`, ...) skip the host;
  // any other scheme is read, because skipping it is a bypass with a new name.
  assert.deepEqual(hostCandidates("x://bad.com/a").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostCandidates("vscode://bad.com/x").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostCandidates("file://bad.com/x"), []);
});

test("a bare IDN domain is a known gap, pinned here rather than assumed closed", () => {
  // `BARE_DOMAIN` is ASCII-only; the scheme form is punycoded by `new URL()`, so
  // one site answers two ways. Fixing this is a new rule (#781), not this ticket.
  assert.deepEqual(hostCandidates("site:evil.中国"), []);
  assert.deepEqual(hostCandidates("https://evil.中国/x").map((c) => c.host), ["evil.xn--fiqs8s"]);
});

test("a bare scheme-less host in prose is judged like a URL", () => {
  // `site:` is a search operator, not a scheme; skipping it would hide the host.
  assert.deepEqual(hostCandidates("site:bad.com 财报").map((c) => c.host), ["bad.com"]);
  // A real non-http scheme stays out of scope.
  assert.deepEqual(hostCandidates("ftp://bad.com/a"), []);
});

test("a file name, an address and a version stay out of the bare pass", () => {
  // Each of these is a heuristic in `bareHost`; without a row here, deleting one
  // brings back a wave of false asks and CI stays green.
  assert.deepEqual(hostCandidates("user@example.com"), []);
  assert.deepEqual(hostCandidates("main.py"), []);
  assert.deepEqual(hostCandidates("main.py/a").map((c) => c.host), ["main.py"]);
  assert.deepEqual(hostCandidates("example.com:8080").map((c) => c.host), ["example.com"]);
  assert.deepEqual(hostCandidates("1.2.3.4"), []);
});

test("a scheme longer than any fixed window is still read", () => {
  // The prefix scan follows the scheme's own characters, so length is not a limit.
  const long = "x-" + "a".repeat(40);
  assert.deepEqual(hostCandidates(long + "://bad.com/a").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostCandidates("mailto:someone@bad.com"), []);
});

test("a site field is parsed as a host, not as prose", () => {
  assert.deepEqual(hostFieldCandidates("https://bad.com/x").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostFieldCandidates("bad.com/path").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostFieldCandidates("example.com:8080").map((c) => c.host), ["example.com"]);
  // A `.py` suffix is a file in prose; in a field that names a site it is a host.
  assert.deepEqual(hostFieldCandidates("script.py").map((c) => c.host), ["script.py"]);
  // A vertical id is a word, not a host.
  assert.deepEqual(hostFieldCandidates("finance"), []);
  assert.deepEqual(hostFieldCandidates(""), []);
});

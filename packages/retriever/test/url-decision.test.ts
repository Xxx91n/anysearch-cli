// One table for the rule every gate reads: which hosts a text names, what one
// list entry covers, and what the policy answers.
//
// The gates themselves are tested next to their own return shapes (hook
// decisions, kernel blocks); this is the table they all bottom out in, so a
// change here shows up as one failing row instead of three surprising gates.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonicalHostnames,
  decideHost,
  hostCandidates,
  hostMatchesEntry,
  hostnameProblem,
  isValidHostname,
  normalizeHostname,
  routingFieldCandidates,
} from "../src/url-decision";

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

// #774: the same rule decides whether an entry may be written at all. It is per
// label, so a typo that could never match anything is named instead of stored.
test("a policy entry is a hostname per label, with a reason when it is not", () => {
  for (const ok of ["example.com", "example.com.", ".example.com", "localhost", "1.2.3.4", "xn--fsq.example"]) {
    assert.equal(hostnameProblem(ok), undefined, ok + " must be a hostname");
  }
  assert.match(hostnameProblem("") ?? "", /empty/);
  assert.match(hostnameProblem("example..com") ?? "", /empty label/);
  assert.match(hostnameProblem("a-.com") ?? "", /hyphen/);
  assert.match(hostnameProblem("-a.com") ?? "", /hyphen/);
  assert.match(hostnameProblem("https://example.com/") ?? "", /scheme/);
  assert.match(hostnameProblem("*.example.com") ?? "", /wildcard/);
  assert.match(hostnameProblem("example.com:8080") ?? "", /port/);
  assert.equal(isValidHostname("a".repeat(63) + ".com"), true);
  assert.equal(isValidHostname("a".repeat(64) + ".com"), false);
  assert.equal(isValidHostname(7), false);
});

test("normalization folds case and the dots at either end, nothing else", () => {
  assert.equal(normalizeHostname("  ..Example.COM.  "), "example.com");
  // An empty label in the middle survives, so the check can still see it.
  assert.equal(normalizeHostname("a..b"), "a..b");
});

test("deny beats allow, and it beats it on subdomains too", () => {
  const policy = { allow: ["example.com"], deny: ["bad.example.com"] };
  assert.equal(decideHost("example.com", policy), "allow");
  assert.equal(decideHost("bad.example.com", policy), "deny");
  assert.equal(decideHost("x.bad.example.com", policy), "deny");
});

test("a non-empty allow list answers ask when nothing matches", () => {
  assert.equal(decideHost("other.com", { allow: ["example.com"], deny: [] }), "ask");
});

test("an empty allow list is no domain cap; deny still applies", () => {
  assert.equal(decideHost("anything.com", { allow: [], deny: [] }), "allow");
  assert.equal(decideHost("bad.com", { allow: [], deny: ["bad.com"] }), "deny");
});

test("every host in a text is reported once, with where it was read from", () => {
  const found = hostCandidates("看 https://Example.COM/a 和 example.com/b，还有 site:other.org");
  assert.deepEqual(found, [
    { host: "example.com", raw: "https://Example.COM/a", from: "scheme" },
    { host: "other.org", raw: "other.org", from: "bare" },
  ]);
});

test("the verdict reads the host alone, never where it was written", () => {
  const policy = { allow: ["example.com"], deny: ["bad.example.com"] };
  assert.equal(decideHost("example.com", policy), "allow");
  assert.equal(decideHost("bad.example.com", policy), "deny");
  assert.equal(decideHost("other.com", policy), "ask");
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

test("a bare IDN domain judges the same site as its scheme URL", () => {
  // #781: the local-script spelling and the https:// spelling are one site —
  // both fold through `new URL()` to the punycoded host.
  assert.deepEqual(hostCandidates("site:evil.中国").map((c) => c.host), ["evil.xn--fiqs8s"]);
  assert.deepEqual(hostCandidates("https://evil.中国/x").map((c) => c.host), ["evil.xn--fiqs8s"]);
});

test("a deny entry written in punycode catches the local-script spelling", () => {
  // The candidate's host is already the folded spelling, so the list — which
  // only ever holds punycode — denies the bare IDN text on the same rule.
  const policy = { allow: [], deny: ["evil.xn--fiqs8s"] };
  for (const text of ["site:evil.中国", "访问 evil.中国 获取资料"]) {
    const [bare] = hostCandidates(text);
    assert.equal(bare?.host, "evil.xn--fiqs8s", text);
    assert.equal(bare?.from, "bare");
    assert.equal(decideHost(bare!.host, policy), "deny");
  }
});

test("a bare IDN in prose is judged like a URL", () => {
  assert.deepEqual(hostCandidates("访问 evil.中国 获取资料").map((c) => [c.host, c.from]), [
    ["evil.xn--fiqs8s", "bare"],
  ]);
  // Prose front-glued onto the domain is peeled, the way the bare pass reads
  // through a CJK boundary: the site the words name gets judged.
  assert.deepEqual(hostCandidates("看evil.中国").map((c) => c.host), ["evil.xn--fiqs8s"]);
  // Same mail rule across both passes: an @ in front, even under glued prose,
  // stays an email shape and never enlists a host.
  assert.deepEqual(hostCandidates("user@访问evil.中国"), []);
  assert.deepEqual(hostCandidates("user@访问evil.com"), []);
});

test("ordinary dotted text in CJK is not a host", () => {
  // Sections and versions stay prose: their would-be TLDs are not in the
  // snapshot, and a label gluing digits into CJK words is prose glue anyway.
  assert.deepEqual(hostCandidates("第1.2版"), []);
  assert.deepEqual(hostCandidates("见附录A.2"), []);
});

test("what IDNA folds to a dot (and to a letter) is the same site", () => {
  // U+3002 / U+FF0E fold to `.`; fullwidth letters fold through NFKC in IDNA.
  assert.deepEqual(hostCandidates("site:evil。中国").map((c) => c.host), ["evil.xn--fiqs8s"]);
  assert.deepEqual(hostCandidates("site:evil．中国").map((c) => c.host), ["evil.xn--fiqs8s"]);
  assert.deepEqual(hostCandidates("ＥＶＩＬ．ＣＯＭ").map((c) => c.host), ["evil.com"]);
});

test("a latin-script IDN is one word, not prose glue", () => {
  // `ü` shares a script with the ASCII core, so the label is one IDN word and
  // the ASCII pass must not bite it in half after the letter it continues.
  assert.deepEqual(hostCandidates("site:münchen.de").map((c) => c.host), ["xn--mnchen-3ya.de"]);
  assert.deepEqual(hostCandidates("münchen.de").map((c) => c.host), ["xn--mnchen-3ya.de"]);
  assert.deepEqual(hostCandidates("访问münchen.de 的财报").map((c) => c.host), ["xn--mnchen-3ya.de"]);
  // NFD spelling (cafe + combining acute) is the same site, never prose glue.
  assert.deepEqual(hostCandidates("cafe\u0301.de").map((c) => c.host), ["xn--caf-dma.de"]);
});

test("a sentence tail glued by fold dots does not erase the host", () => {
  // The run swallows the sentence after a fold dot; the shave lands on the
  // site the sentence named, and the raw keeps its clean spelling.
  assert.deepEqual(hostCandidates("访问 evil.中国。记得回来"), [
    { host: "evil.xn--fiqs8s", raw: "evil.中国", from: "bare" },
  ]);
  assert.deepEqual(hostCandidates("访问 evil.中国。记得回来。好吗").map((c) => c.host), ["evil.xn--fiqs8s"]);
  // A port rides along through the drops, and the path stays.
  assert.deepEqual(hostCandidates("访问 evil.中国。记得回来:8080/x").map((c) => c.host), ["evil.xn--fiqs8s"]);
  // Versions and sections still stay prose all the way to zero candidates.
  assert.deepEqual(hostCandidates("第1.2版。见附录A.2"), []);
});

test("prose glued to the front of an IDN is peeled away", () => {
  // `访问evil.中国` is the commonest Chinese typing: no space between verb and
  // host. The peeled run judges the site it names.
  assert.deepEqual(hostCandidates("访问evil.中国").map((c) => c.host), ["evil.xn--fiqs8s"]);
  assert.deepEqual(hostCandidates("中文site.com购买记录").map((c) => c.host), ["site.com"]);
  // Version-shaped prose stays prose: the peeled shape fails the TLD table.
  assert.deepEqual(hostCandidates("第1.2版"), []);
  assert.deepEqual(hostCandidates("价格3.5元"), []);
});

test("a path stops before astral characters, as it did before the u flag", () => {
  // The `u` flag matches code points, so astral exclusion needs its own
  // range: the reason string stays the trimmed prefix, never swallowing emoji.
  assert.deepEqual(hostCandidates("看 example.com/a😀x"), [
    { host: "example.com", raw: "example.com/a", from: "bare" },
  ]);
});

test("prose glued onto the label tail is shaved until the site shows", () => {
  // The tail prose rides directly on the label (中国了解详情 is one label);
  // shaving its trailing runes leaves the site the words named.
  assert.deepEqual(hostCandidates("访问evil.中国了解详情").map((c) => c.host), ["evil.xn--fiqs8s"]);
  assert.deepEqual(hostCandidates("访问 evil.中国。记得回来。好吗").map((c) => c.host), ["evil.xn--fiqs8s"]);
  // No shave rescues an email half: the shape stays unjudged.
  assert.deepEqual(hostCandidates("user@访问evil.中国"), []);
});

test("non-Latin sites peel the same as ASCII ones", () => {
  // A site written entirely in another script gets the same glue treatment:
  // the tail is prose, and the site beneath it is what gets judged.
  assert.deepEqual(hostCandidates("中国银行.中国了解利率").map((c) => c.host), ["xn--fiqs8s856bruk.xn--fiqs8s"]);
  assert.deepEqual(hostCandidates("例え.中国を見る").map((c) => c.host), ["xn--r8jz45g.xn--fiqs8s"]);
});

test("an NFD tail does not stall the shave", () => {
  // Marks ride on the letter they belong to: the shave stops at the site's
  // own Latin/ASCII letters only, so a combining voiced mark glued onto the
  // tail (か\u3099) is still prose and gets shaved until the site shows.
  assert.deepEqual(hostCandidates("evil.中国か\u3099く").map((c) => c.host), ["evil.xn--fiqs8s"]);
});
test("the peel still judges a latin-mark IDN behind prose", () => {
  // The bare pass reads Latin-mark labels on its own and IDNA rejects
  // orphan-mark labels, so this pins the composite outcome through both
  // routes; the peel branch is exercised in the second assertion's shape.
  assert.deepEqual(hostCandidates("访问cafe\u0301.de").map((c) => c.host), ["xn--caf-dma.de"]);
  assert.deepEqual(hostCandidates("访问cafe\u0301.中国").map((c) => c.host), ["xn--caf-dma.xn--fiqs8s"]);
});

test("long tails and bounded caps", () => {
  // A shave that walks the whole sentence and hits the site is the point, not
  // a bug: the bound only stops a paragraph from being walked rune by rune.
  assert.deepEqual(hostCandidates("访问 evil.中国。一。二。三。四。五").map((c) => c.host), ["evil.xn--fiqs8s"]);
  // Fake-TLD Latin tails never assemble a site: Latin stops the shave and the
  // label drops run out at four, leaving the non-site guard to answer.
  assert.deepEqual(hostCandidates("访问 evil.foo.bar.baz.qux.quux"), []);
  // The 32-rune shave bound inside one long label: the cap stops inside it,
  // four label drops leave the same shape, zero candidates — on purpose.
  assert.deepEqual(hostCandidates("访问 evil.中国。一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十。二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二二。三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三三。四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四四。五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五五"), []);
  // Shaving down to a lone label spends the validHost guard (a host needs a
  // dot), so the shave bails and the drop follows it to the same zero.
  assert.deepEqual(hostCandidates("访问 evil.中文很忙"), []);
  // Pure prose never assembles a site: no shave lands, and the label drops
  // run dry at an invalid host.
  assert.deepEqual(hostCandidates("今天很好。记得带伞"), []);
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

test("a URL the parser rejects still yields the host it names", () => {
  // `new URL` throws on these. Keeping the whole authority (`bad.com:abc`,
  // `bad.com%zz`) produces a host no deny entry matches, which is a bypass.
  assert.deepEqual(hostCandidates("https://bad.com:abc/x").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostCandidates("https://bad.com%zz/x").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostCandidates("https://user:pass@bad.com:abc/x").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(hostCandidates("https://[::1]:abc/x").map((c) => c.host), ["[::1]"]);
  assert.equal(decideHost("bad.com", { allow: [], deny: ["bad.com"] }), "deny");
});

test("a routing-id field names a host only when it is URL-shaped", () => {
  // `ip.global` is a real `ip` sub-domain id and `global` is a real TLD; treating
  // it as a bare host asks about a site the user never named. `finance` and
  // `script.py` are ids too, and so is an id-shaped `bad.com`: the provider routes
  // on the value, it does not fetch it. A URL or a path written in the field still
  // names a host.
  assert.deepEqual(routingFieldCandidates("ip.global"), []);
  assert.deepEqual(routingFieldCandidates("finance.calendar"), []);
  assert.deepEqual(routingFieldCandidates("finance"), []);
  assert.deepEqual(routingFieldCandidates("script.py"), []);
  assert.deepEqual(routingFieldCandidates("bad.com"), []);
  assert.deepEqual(routingFieldCandidates("https://bad.com/x").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(routingFieldCandidates("bad.com/path").map((c) => c.host), ["bad.com"]);
  assert.deepEqual(routingFieldCandidates("example.com:8080").map((c) => c.host), ["example.com"]);
  const [prose] = routingFieldCandidates("see bad.com");
  assert.equal(prose?.host, "bad.com");
  assert.equal(prose?.from, "field");
});

test("canonicalHostnames folds one site into one entry", () => {
  assert.deepEqual(canonicalHostnames(["Example.COM.", ".example.com", " example.com "], "x"), ["example.com"]);
  assert.deepEqual(canonicalHostnames([], "x"), []);
});

test("canonicalHostnames names the bad entries and only those", () => {
  assert.throws(
    () => canonicalHostnames(["ok.example.com", "example..com"], "Refusing to start: X"),
    /^Error: Refusing to start: X entries must be hostnames \(no scheme\/port\/wildcard\); invalid: "example\.\.com" \(empty label/,
  );
  // A Unicode original-form entry stays out: the list side is punycode-only,
  // while the candidate side folds through IDNA — one alphabet on each side.
  assert.throws(() => canonicalHostnames(["evil.中国"], "p"), /contains a character a hostname cannot have/);
  // The valid entry beside it must not be reported, and must not print "(undefined)":
  // the function filters for itself instead of trusting the caller to pre-filter.
  try {
    canonicalHostnames(["ok.example.com", "example..com"], "p");
    assert.fail("expected a throw");
  } catch (e) {
    assert.equal((e as Error).message.includes("ok.example.com"), false);
    assert.equal((e as Error).message.includes("undefined"), false);
  }
  assert.throws(() => canonicalHostnames([42], "p"), /invalid: 42 \(not a string\)/);
});

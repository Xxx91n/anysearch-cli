// Which hosts a piece of text names, and what the URL policy says about them.
//
// One rule for both halves, so the three gates only translate the answer into
// their own shape. A bare domain counts as a host, or `site:bad.com` walks
// around the list.
//
// Design: bare IDN and scheme spellings fold to the same host; prose glued
// around the domain peels off; the list side stays punycode-only.
//
// Design: no dependencies on purpose — this module is bundled into hook
// processes, and the retriever barrel would drag typebox in.

import { TLD_SNAPSHOT } from "./tlds.generated.js";

export interface HostCandidate {
  /** Host as the policy compares it: lowercased, punycoded, no port. */
  host: string;
  /** The text this came from, for the user-facing reason — never rewritten in place. */
  raw: string;
  /**
   * How the host was read: `scheme` an explicit http(s) URL, `bare` a domain
   * inferred from prose, `field` a structured tool field (a site value, or a
   * routing-id field that turned out to carry a URL). The gates use it to say
   * where the host came from.
   */
  from: "scheme" | "bare" | "field";
}

/** The two lists a URL decision reads. An empty allow list means no domain cap. */
export interface HostPolicy {
  allow: readonly string[];
  deny: readonly string[];
}

/** What the policy alone can say: deny wins, allow covers, and the rest is a human's call. */
export type HostDecision = "deny" | "allow" | "ask";

// TLDs that read as artifacts, not sites, when the text carries no URL marker:
// common file extensions (`.so`, `.md`) and the reserved `.bar`/`.foo`. Country
// and brand TLDs are deliberately absent — `amazon.in` without a path still has
// to be judged.
const NON_SITE_TLDS: Record<string, true> = {
  ac: true, am: true, as: true, cc: true, cr: true, inc: true, java: true, map: true, md: true,
  mk: true, ml: true, mm: true, mov: true, mo: true, ninja: true, pm: true, ps: true, py: true,
  rs: true, sh: true, so: true, sv: true, tf: true, zip: true, bar: true, foo: true,
};
const BRACKET_OPEN: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
// Schemes the gate does not cover. `site:` is deliberately absent: it is a search
// operator, and its host must be judged like any other.
const NON_HTTP_SCHEMES: Record<string, true> = {
  mailto: true, ftp: true, ftps: true, ssh: true, git: true, file: true, javascript: true,
  data: true, tel: true, urn: true, ws: true, wss: true, magnet: true, news: true, irc: true,
  xmpp: true, sms: true, mms: true,
};

// Explicit http(s) URLs. The lookbehind keeps `xhttps://` out and the character
// class stops at whitespace, quotes and angle brackets.
const SCHEME_URL = /(?<![\w+.-])https?:\/\/[^\s<>"'`]+/gi;
// A scheme prefix at the start of a value (`https://`, `x://`). The character
// class is the RFC 3986 scheme grammar, so an unknown scheme still counts.
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
// Latin-script letters and marks are one word with their ASCII core
// (`münchen`, `café`, and café spelled NFD); any other script rammed against
// ASCII (`看example`) is prose around the domain. The word class answers the
// bare matcher and the glue test. The peel and shave stop where the Latin or
// ASCII front of a site begins, which is its own predicate: a mark rides on
// the letter it belongs to and never ends the prose side alone, so an NFD
// tail (か\u3099) is prose there while the word class still accepts the letter.
const SITE_RUNE_SOURCE = "[\\p{Script=Latin}\\p{M}A-Za-z0-9-]";
const SITE_RUNE = new RegExp("^" + SITE_RUNE_SOURCE + "$", "u");
const SITE_STOP = new RegExp("^[\\p{Script=Latin}A-Za-z0-9-]$", "u");

// Bare candidates: at least two dot-separated runs, optional port and path. The
// path stops at any non-ASCII byte, so `看example.com/a这个` yields
// `example.com/a` rather than swallowing the CJK that follows it. The
// lookbehinds are load-bearing: they keep the match from starting mid-host and
// from reading the domain half of an email address. Labels are only
// shape-matched here; `bareHost` decides whether the shape is a host.
const BARE_DOMAIN = new RegExp(
  "(?<![A-Za-z0-9@._-])" + SITE_RUNE_SOURCE + "+(?:\\." + SITE_RUNE_SOURCE + "+)+(?::\\d+)?(?:/[^\\s<>\"'`\\u0080-\\uffff\\u{10000}-\\u{10FFFF}]*)?",
  "gu",
);

// Sister pass for runs with a label the ASCII class cannot see: an IDN in a
// non-Latin script. Separators are what IDNA folds into a dot; pure-ASCII
// spans already belong to `BARE_DOMAIN`, and a mixed-script label that is
// prose around a domain is `isProseGlue`'s call to drop.
const NON_ASCII = /[^\u0000-\u007f]/;

// The dot plus what IDNA folds into a dot: the matcher and the prose-glue
// splitter must fold exactly the same set, so both build on this one class.
const IDN_DOT = /[.\u3002\uFF0E\uFF61]/;
const TRAILING_FOLD_DOTS = new RegExp(IDN_DOT.source + "+$");

const BARE_IDN_DOMAIN = new RegExp(
  "(?<![A-Za-z0-9@._-])[\\p{L}\\p{N}\\p{M}-]+" +
  "(?:" + IDN_DOT.source + "[\\p{L}\\p{N}\\p{M}-]+)+" +
  "(?::\\d+)?(?:/[^\\s<>\"'`\\u0080-\\uffff\\u{10000}-\\u{10FFFF}]*)?",
  "gu",
);

/** Split a value at its first path marker: `head` is the authority part,
 * `rest` the untouched path/query tail. */
function splitAuthority(value: string): { head: string; rest: string } {
  const cut = value.search(/[/?#]/);
  return cut === -1 ? { head: value, rest: "" } : { head: value.slice(0, cut), rest: value.slice(cut) };
}

/** A plain-text port peeled off the authority (the reason string keeps it). */
function withoutPort(value: string): string {
  return value.replace(/:\d+$/, "");
}

/** The authority slice a host decision can be taken on. */
function authorityOf(value: string): string {
  return withoutPort(splitAuthority(value).head);
}

function isProseGlue(run: string): boolean {
  return authorityOf(run)
    .split(IDN_DOT)
    .some((label) => {
      if (!/[A-Za-z0-9]/.test(label)) return false;
      const nonAscii = label.replace(/[A-Za-z0-9-]/g, "");
      return nonAscii !== "" && ![...nonAscii].every((ch) => SITE_RUNE.test(ch));
    });
}

/** An `@` in front of the host shape, even under glued non-ASCII prose, makes
 * the whole thing an email or userinfo, not a site to judge — one rule for
 * the bare pass, the IDN pass and their peel. */
function emailFront(text: string, start: number): boolean {
  let front = start;
  while (front > 0 && text.charCodeAt(front - 1) >= 0x80) front--;
  return front > 0 && text[front - 1] === "@";
}

/** The front of a run that another script's prose glued on (访问evil.中国),
 * scrolled to where the IDN begins; empty when nothing usable remains. */
function stripProsePrefix(run: string): string {
  let at = 0;
  for (const ch of run) {
    if (SITE_STOP.test(ch)) break;
    at += ch.length;
  }
  return at === 0 ? "" : run.slice(at);
}

/** Index where the `scheme:` prefix of the match at `start` begins (or `start` itself). */
function schemePrefixStart(text: string, start: number): number {
  let from = start;
  while (from > 0 && text[from - 1] === "/") from--;
  if (from > 0 && text[from - 1] === ":") from--;
  while (from > 0 && /[A-Za-z0-9+.-]/.test(text[from - 1])) from--;
  return from;
}

/** Drops sentence punctuation a URL picked up by sitting in prose (GFM autolink rules). */
function trimPunctuation(candidate: string): string {
  let text = candidate;
  for (;;) {
    const last = text.slice(-1);
    if (/[.,;:!?'"]/.test(last)) { text = text.slice(0, -1); continue; }
    const open = BRACKET_OPEN[last];
    if (open !== undefined) {
      // A balanced pair inside a path is part of the URL; only the extra closing
      // brackets a sentence leaves behind are trimmed (GFM autolink rule).
      const closes = text.split(last).length - 1;
      const opens = text.split(open).length - 1;
      if (closes > opens) { text = text.slice(0, -1); continue; }
    }
    return text;
  }
}

/**
 * The one spelling of a host: trimmed, lowercased, dots at either end dropped, so
 * `example.com.`, `.example.com` and `example.com` are one site.
 */
export function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
}

/** LDH label, 1–63 characters: no empty label, no hyphen at either end. */
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOSTNAME_LENGTH = 253;

/**
 * Why this entry is not a hostname, or `undefined` when it is. Checked per label:
 * one label (`localhost`), dotted-decimal IPv4 and punycode are legal, an empty
 * label or a hyphen at either end is not — the caller can name the entry.
 */
export function hostnameProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return "not a string";
  const host = normalizeHostname(value);
  if (host.length === 0) return "empty";
  if (host.length > MAX_HOSTNAME_LENGTH) return "longer than " + MAX_HOSTNAME_LENGTH + " characters";
  const labels = host.split(".");
  if (labels.some((label) => label.length === 0)) return "empty label (two dots in a row)";
  if (labels.some((label) => label.length > 63)) return "a label longer than 63 characters";
  if (labels.some((label) => label.startsWith("-") || label.endsWith("-"))) return "a label starts or ends with a hyphen";
  if (labels.some((label) => !HOSTNAME_LABEL.test(label))) return "contains a character a hostname cannot have (no scheme, port, path or wildcard)";
  return undefined;
}

/**
 * Is this a legal hostname? Spelling is not part of the answer: `Example.COM.`
 * passes and still needs `normalizeHostname` before it is compared or stored.
 */
export function isValidHostname(value: unknown): value is string {
  return hostnameProblem(value) === undefined;
}

/** The rejection sentence: the caller's prefix, then each bad entry with its own reason. */
function invalidHostnameMessage(values: readonly unknown[], prefix: string): string {
  return prefix + " entries must be hostnames (no scheme/port/wildcard); invalid: "
    + values.map((v) => JSON.stringify(v) + " (" + hostnameProblem(v) + ")").join(", ");
}

/**
 * Validate a whole list and hand it back in canonical spelling, one entry per
 * site; throws naming every entry that is not a hostname.
 */
export function canonicalHostnames(values: readonly unknown[], prefix: string): string[] {
  const good: string[] = [];
  const bad: unknown[] = [];
  for (const value of values) {
    if (isValidHostname(value)) good.push(value);
    else bad.push(value);
  }
  if (bad.length > 0) throw new Error(invalidHostnameMessage(bad, prefix));
  return [...new Set(good.map(normalizeHostname))];
}

/** Structural check for a host we inferred ourselves: LDH labels, no empties, sane lengths. */
function validHost(host: string): boolean {
  // One label in prose is a machine name (`localhost`), not a site to judge.
  // The same word in a policy list is legal — see `hostnameProblem`.
  return host.includes(".") && isValidHostname(host);
}

/** Does this value carry URL syntax — a scheme, path, query, port or `www.`? */
function urlShaped(value: string): boolean {
  return SCHEME_PREFIX.test(value) ||
    /^www\./i.test(value) || /[/?#]/.test(value) || /:\d+(?:$|[/?#])/.test(value);
}

/** The host's one identity on the wire: IDN labels folded through the same
 * parser the scheme path uses, so both spellings of a site land on one host.
 * Pure-ASCII hosts skip the round trip (`new URL` would be an identity). */
function toPunycodeHost(host: string): string | null {
  if (!NON_ASCII.test(host)) return host;
  try {
    return normalizeHostname(new URL("http://" + host).hostname);
  } catch {
    return null;
  }
}

/** The host part of a URL the parser rejected: authority minus userinfo, port and any `%…` tail. */
function authorityHost(raw: string): string | null {
  const prefix = SCHEME_PREFIX.exec(raw);
  if (!prefix) return null;
  const authority = raw.slice(prefix[0].length).split(/[/?#\s]/)[0];
  if (authority.length === 0) return null;
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  const ipv6 = /^\[[0-9A-Fa-f:.]+\]/.exec(hostPort)?.[0];
  if (ipv6) return normalizeHostname(ipv6);
  // `bad.com:abc` has no numeric port and `bad.com%zz` carries junk; both still
  // start with the host, and that prefix is what the deny list has to see. The
  // prefix still has to look like a host: a single label or an underscore
  // spelling produces no candidate here.
  const host = normalizeHostname(hostPort.split(":")[0].split("%")[0]);
  return validHost(host) ? host : null;
}

/** Shave a glued prose tail until the snapshot answers, in cheap order: whole
 * label cut-backs at each fold-dot boundary first, then the final label rune
 * by rune — one fold per candidate, 32 at most, so a paragraph is never
 * walked rune by rune. Null when nothing lands. */
function shaveToTld(authority: string): string | null {
  const runes = [...authority];
  const dots: number[] = [];
  for (let i = 0; i < runes.length; i++) if (IDN_DOT.test(runes[i])) dots.push(i);
  const lastDot = dots.length > 0 ? dots[dots.length - 1] : -1;
  const candidates: string[] = [];
  for (let d = dots.length - 1; d >= 0; d--) candidates.push(runes.slice(0, dots[d]).join(""));
  for (let cut = runes.length - 1; cut > lastDot + 1; cut--) {
    // The site's own tail begins at its first Latin/ASCII letter or digit
    // (config.toml stays a file). Marks ride on the letter they belong to, so
    // a combining tail (か\u3099) is still prose here and gets shaved off.
    if (SITE_STOP.test(runes[cut])) break;
    candidates.push(runes.slice(0, cut).join(""));
  }
  let attempts = 0;
  for (const raw of candidates) {
    if (++attempts > 32) return null;
    const candidate = normalizeHostname(raw.replace(TRAILING_FOLD_DOTS, ""));
    const host = toPunycodeHost(candidate);
    if (host === null || !validHost(host)) continue;
    const tld = host.slice(host.lastIndexOf(".") + 1);
    if (TLD_SNAPSHOT.has(tld)) return candidate;
  }
  return null;
}

/** The authority back to, and excluding, its last fold-dot separator — the
 * label-drop step of the bare pass; null when no separator exists at all. */
function stripLastLabel(authority: string): string | null {
  const runes = [...authority];
  for (let i = runes.length - 1; i > 0; i--) {
    if (IDN_DOT.test(runes[i])) return runes.slice(0, i).join("");
  }
  return null;
}

function bareHost(candidate: string): HostCandidate | null {
  const { head: firstHead, rest } = splitAuthority(trimPunctuation(candidate));
  let head = firstHead;
  let shavedOnce = false;
  // A prose tail glued on by fold dots (`evil.中国。记得回来`) makes the final
  // label words, not a TLD. Dropping tail labels tries again; prose tails are
  // short, so five attempts bound a pathological run to the same no-candidate
  // the plain rule gives it.
  for (let drops = 0; ; drops++) {
    const port = /:\d+$/.exec(head)?.[0] ?? "";
    const authority = withoutPort(head);
    const raw = head + rest;
    // An `@` means email or userinfo; neither is a host we gate here.
    if (authority.includes("@")) return null;
    // A port, a path or a `www.` prefix is the text saying "this is a URL",
    // which is what lets `main.py/a` through while `main.py` stays a file.
    const urlMarked = urlShaped(raw);
    const host = toPunycodeHost(normalizeHostname(authority));
    if (host === null || !validHost(host)) return null;
    // Bare IPs are only gated when they carry a scheme: `1.2.3.4` on its own is
    // far more often a version than an address.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
    const tld = host.slice(host.lastIndexOf(".") + 1);
    if (!TLD_SNAPSHOT.has(tld)) {
      if (drops >= 4) return null;
      // Prose glued straight onto the final label (`evil.中国了解详情` is one
      // label): one shave per run, then the label drop follows whole.
      if (!shavedOnce) {
        shavedOnce = true;
        const shaved = shaveToTld(authority);
        if (shaved !== null) { head = shaved + port; continue; }
      }
      const trimmed = stripLastLabel(authority);
      if (trimmed === null) return null;
      head = trimmed + port;
      continue;
    }
    if (!urlMarked && NON_SITE_TLDS[tld] === true) return null;
    return { host, raw, from: "bare" };
  }
}

/** Hosts mentioned in one piece of text, one entry per host: explicit URLs first,
 *  then bare domains. */
export function hostCandidates(text: string): HostCandidate[] {
  const seen = new Set<string>();
  const out: HostCandidate[] = [];
  const add = (candidate: HostCandidate | null) => {
    if (!candidate || seen.has(candidate.host)) return;
    seen.add(candidate.host);
    out.push(candidate);
  };
  const schemeRanges: Array<[number, number]> = [];
  for (const match of text.matchAll(SCHEME_URL)) {
    const raw = trimPunctuation(match[0]);
    let candidate: HostCandidate | null = null;
    try {
      const host = normalizeHostname(new URL(raw).hostname);
      // `new URL("https://../")` parses with a hostname of `..`, which normalizes
      // to nothing and is not a host.
      if (host.length > 0) candidate = { host, raw, from: "scheme" };
    } catch {
      // A URL the parser rejects (bad port, stray characters) still names a host:
      // take the host-shaped prefix of its authority, so `bad.com:abc` is judged
      // as `bad.com` and a deny entry cannot be skipped by bad syntax.
      const host = authorityHost(raw);
      if (host) candidate = { host, raw, from: "scheme" };
    }
    add(candidate);
    // Only a range that produced a host counts as covered; a failed parse must not
    // hide the text from the bare pass as well.
    if (candidate) schemeRanges.push([match.index, match.index + match[0].length]);
  }
  for (const [matcher, isIdnPass] of [[BARE_DOMAIN, false], [BARE_IDN_DOMAIN, true]] as const) {
    for (const match of text.matchAll(matcher)) {
      const start = match.index;
      let runText = match[0];
      // An `@` shielding the run's front is an email/userinfo shape; the peel
      // would step past the lookbehind, so both passes crawl back over the
      // non-ASCII stretch and refuse to resurrect it.
      if (emailFront(text, start)) continue;
      if (isIdnPass) {
        if (!NON_ASCII.test(runText) || isProseGlue(runText)) {
          // Prose in another script glued onto the front of the run
          // (`访问evil.中国`) names the domain all the same; peel it off, the
          // way the bare pass already reads through a CJK boundary.
          const stripped = stripProsePrefix(runText);
          if (!NON_ASCII.test(stripped) || isProseGlue(stripped)) continue;
          runText = stripped;
        }
      }
      const end = start + match[0].length;
      if (schemeRanges.some(([from, to]) => start < to && end > from)) continue;
      // `ftp://example.com`, `mailto:example.com` and friends are out of scope: the
      // gate is about http(s) hosts, so the bare pass must not pick their host up
      // either. Only those listed schemes skip the host — an unknown scheme
      // (`x://bad.com`) is exactly the bypass a bare `site:bad.com` used to be, so
      // it gets read and judged. A bare `//` matches no scheme and is read too.
      // Walk back over the scheme's own characters instead of a fixed window: a
      // scheme name has no length limit, and slicing the whole prefix would copy
      // the text once per host.
      const scheme = /([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/)?$/.exec(text.slice(schemePrefixStart(text, start), start));
      if (scheme && NON_HTTP_SCHEMES[scheme[1].toLowerCase()] === true) continue;
      add(bareHost(runText));
    }
  }
  return out;
}

/**
 * Hosts named by a structured field whose whole value is a site: a URL, or a bare
 * host. No prose heuristics apply here — a field is not a sentence, so `.py` or a
 * bare IP in a site field is a host, not a file or a version.
 */
function hostFieldCandidates(value: string): HostCandidate[] {
  const raw = value.trim();
  if (raw.length === 0) return [];
  const hosts: string[] = [];
  if (SCHEME_PREFIX.test(raw)) {
    try {
      hosts.push(new URL(raw).hostname);
    } catch {
      const host = authorityHost(raw);
      if (host) hosts.push(host);
    }
  } else {
    const bare = authorityOf(raw);
    // Same rule the bare pass holds: an `@` names an email or userinfo, not a
    // site, and the fold would swallow it as a userinfo prefix.
    if (!bare.includes("@")) hosts.push(bare);
  }
  return hosts
    .map((value) => toPunycodeHost(normalizeHostname(value)))
    .filter((host): host is string => host !== null && validHost(host))
    .map((host) => ({ host, raw, from: "field" as const }));
}

/** A vertical routing id: `finance`, `finance.calendar`, `ip.global`. */
const ROUTING_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

/**
 * Hosts named by a routing-id field (`verticalDomain`, `verticalSubDomain`).
 * Those fields carry ids the provider routes on, not sites: `ip.global` is the one
 * `ip` sub-domain id whose last label is a real TLD, and treating it as a bare
 * host asks about a site the user never named. Only a URL-shaped value can name a
 * host here; an id is skipped, and a value that is neither is prose, scanned the
 * normal way so an embedded URL cannot ride along.
 */
export function routingFieldCandidates(value: string): HostCandidate[] {
  const raw = value.trim();
  if (raw.length === 0) return [];
  if (urlShaped(raw)) {
    const hosts = hostFieldCandidates(raw);
    if (hosts.length > 0) return hosts;
  }
  if (ROUTING_ID.test(raw)) return [];
  return hostCandidates(raw).map((candidate) => ({ ...candidate, from: "field" as const }));
}

/**
 * Does one policy entry cover this host? Both sides go through
 * `normalizeHostname`, so `.example.com` and `example.com.` written in a TOML
 * file mean the same site, and a subdomain matches its parent.
 *
 * Argument order is (entry, host); a swapped call still passes a naive suffix test.
 */
export function hostMatchesEntry(entry: string, host: string): boolean {
  const normalized = normalizeHostname(entry);
  const normalizedHost = normalizeHostname(host);
  return normalized.length > 0 && (normalizedHost === normalized || normalizedHost.endsWith("." + normalized));
}

/**
 * Deny → allow → ask, in that order. `ask` means no list decided, so the caller
 * has to get a human's answer. Deny is checked for every host, including one the
 * user wrote.
 */
export function decideHost(host: string, policy: HostPolicy): HostDecision {
  const normalized = normalizeHostname(host);
  if (policy.deny.some((entry) => hostMatchesEntry(entry, normalized))) return "deny";
  // An empty allow list is "no domain cap", not "ask about everything": that is
  // how fetch admission has always read it, and the other two gates follow it.
  if (policy.allow.length === 0) return "allow";
  if (policy.allow.some((entry) => hostMatchesEntry(entry, normalized))) return "allow";
  return "ask";
}

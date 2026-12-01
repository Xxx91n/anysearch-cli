// Which hosts a piece of text names, and what the URL policy says about them.
//
// Design: both halves live here — "which hosts does this text touch" and "is
// this host allowed" — so the three gates share one rule and only translate its
// answer into their own return shape. A bare domain counts as a host: if only
// `http(s)://` counted, `site:bad.com` would be a way around the list.
//
// Known limit: a bare domain is only recognized in ASCII. `site:evil.中国` is not
// a candidate, while `https://evil.中国` is read and punycoded by `new URL()`; the
// policy lists hold punycode, so the two spellings of one site do not answer the
// same today. Fixing it means teaching the bare pass IDN, which is a new rule for
// the gates, not a tidy-up — tracked as #781.
//
// Design: no dependencies on purpose — this module is bundled into hook processes,
// and importing the retriever barrel would drag typebox into every hook bundle.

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

// Real TLDs that are also common source or build artifacts. The question for each
// entry is which use dominates the text this gate sees: `.so`, `.cc`, `.sh` and
// `.md` are overwhelmingly files, so they stay. A country or brand TLD used by real
// sites — `.in`, `.pl`, `.la`, `.org`, `.app` — does not: blacklisting it would let
// `amazon.in` or `cash.app` written without a path, port or `www.` slip past unseen.
// Those therefore ask. `Makefile.in`, `libfoo.la` and `script.pl` asking too is the
// price, and an explicit scheme or any path still catches the site form.
const FILE_EXT_TLDS: Record<string, true> = {
  ac: true, am: true, as: true, cc: true, cr: true, inc: true, java: true, map: true, md: true,
  mk: true, ml: true, mm: true, mov: true, mo: true, ninja: true, pm: true, ps: true, py: true,
  rs: true, sh: true, so: true, sv: true, tf: true, zip: true,
};
const PLACEHOLDER_TLDS: Record<string, true> = { bar: true, foo: true };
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
// Bare candidates: at least two dot-separated runs, ASCII only, optional port and
// path. The path stops at any non-ASCII byte, so `看example.com/a这个` yields
// `example.com/a` rather than swallowing the CJK that follows it. The lookbehinds
// are load-bearing: they keep the match from starting mid-host and from reading
// the domain half of an email address. Labels are only shape-matched here;
// `bareHost` is what decides whether the shape is a host.
const BARE_DOMAIN =
  /(?<![A-Za-z0-9@._-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:\/[^\s<>"'`\u0080-\uffff]*)?/g;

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

/** Lowercases and drops the trailing dots an FQDN may carry, so `example.com.` matches `example.com`. */
function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

/** Structural check for a host we inferred ourselves: LDH labels, no empties, sane lengths. */
function validHost(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** The host part of a URL the parser rejected: authority minus userinfo, port and any `%…` tail. */
function authorityHost(raw: string): string | null {
  const prefix = SCHEME_PREFIX.exec(raw);
  if (!prefix) return null;
  const authority = raw.slice(prefix[0].length).split(/[/?#\s]/)[0];
  if (authority.length === 0) return null;
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  const ipv6 = /^\[[0-9A-Fa-f:.]+\]/.exec(hostPort)?.[0];
  if (ipv6) return normalizeHost(ipv6);
  // `bad.com:abc` has no numeric port and `bad.com%zz` carries junk; both still
  // start with the host, and that prefix is what the deny list has to see.
  const host = normalizeHost(hostPort.split(":")[0].split("%")[0]);
  return validHost(host) ? host : null;
}

function bareHost(candidate: string): HostCandidate | null {
  const raw = trimPunctuation(candidate);
  const [authority] = raw.split(/[/?#]/);
  // An `@` means email or userinfo; neither is a host we gate here.
  if (authority.includes("@")) return null;
  const withoutPort = authority.replace(/:\d+$/, "");
  // A port, a path or a `www.` prefix is the text saying "this is a URL", which
  // is what lets `main.py/a` through while `main.py` stays a file.
  const urlMarked = withoutPort !== authority || raw.length > authority.length || withoutPort.toLowerCase().startsWith("www.");
  const host = normalizeHost(withoutPort);
  if (!validHost(host)) return null;
  // Bare IPs are only gated when they carry a scheme: `1.2.3.4` on its own is
  // far more often a version than an address.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (!TLD_SNAPSHOT.has(tld)) return null;
  if (!urlMarked && (FILE_EXT_TLDS[tld] === true || PLACEHOLDER_TLDS[tld] === true)) return null;
  return { host, raw, from: "bare" };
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
      const host = normalizeHost(new URL(raw).hostname);
      // `new URL("https://../")` parses with a hostname of `..`, which is not a host.
      if (host.length > 0 && host !== ".") candidate = { host, raw, from: "scheme" };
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
  for (const match of text.matchAll(BARE_DOMAIN)) {
    const start = match.index;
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
    add(bareHost(match[0]));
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
    hosts.push(raw.split(/[/?#]/)[0].replace(/:\d+$/, ""));
  }
  return hosts
    .map(normalizeHost)
    .filter(validHost)
    .map((host) => ({ host, raw, from: "field" as const }));
}

/** A vertical routing id: `finance`, `finance.calendar`, `ip.global`. */
const ROUTING_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

/** Does this value carry URL syntax — a scheme, path, query, port or `www.`? */
function urlShaped(value: string): boolean {
  return SCHEME_PREFIX.test(value) ||
    /^www\./i.test(value) || /[/?#]/.test(value) || /:\d+(?:$|[/?#])/.test(value);
}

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
 * Does one policy entry cover this host? The entry loses a leading dot and a
 * trailing dot, so `.example.com` and `example.com.` written in a TOML file mean
 * the same site, and a subdomain matches its parent.
 *
 * Argument order is (entry, host) — the reverse reads almost the same and the
 * suffix rule is symmetric for plain hosts, so a swapped call can still pass a
 * naive test.
 */
export function hostMatchesEntry(entry: string, host: string): boolean {
  const normalized = entry.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
  const normalizedHost = host.toLowerCase().replace(/\.$/, "");
  return normalized.length > 0 && (normalizedHost === normalized || normalizedHost.endsWith("." + normalized));
}

/**
 * What the policy says about one host: deny → allow → ask, in that order.
 * `ask` is not a refusal and not a permission — it means no list decided, so the
 * gate that called this has to get a human's answer. Deny is checked first and
 * for every host, including a host the user wrote themselves: a denied site is
 * denied however it got into the text. The verdict reads the host alone; where it
 * was written is the caller's business, not this rule's.
 */
export function decideHost(host: string, policy: HostPolicy): HostDecision {
  const normalized = normalizeHost(host);
  if (policy.deny.some((entry) => hostMatchesEntry(entry, normalized))) return "deny";
  // An empty allow list is "no domain cap", not "ask about everything": that is
  // how fetch admission has always read it, and the other two gates follow it.
  if (policy.allow.length === 0) return "allow";
  if (policy.allow.some((entry) => hostMatchesEntry(entry, normalized))) return "allow";
  return "ask";
}

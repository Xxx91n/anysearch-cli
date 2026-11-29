// The docs-domain golden corpus lives in its own repo-root file,
// eval-golden.json. This module owns the entry schema, the eight-dimension
// slice vocabulary, the scope values, and the coverage view computed from the
// corpus.
//
// It takes no runtime imports: scripts/badcase-backfill.mjs loads this file with
// plain node, and a runtime import without a file extension fails to resolve
// there. `import type` is erased by the type stripping and stays fine.

export const DOCS_GOLDEN_SCHEMA = "anysearch/docs-golden@1";

// The only values `scopes` may use; readGoldenFile rejects anything else.
export const GOLDEN_SCOPE_VALUES = ["stub", "live", "both"] as const;
export type GoldenScope = (typeof GOLDEN_SCOPE_VALUES)[number];

// Which lane each scope rides. Adding a scope to the vocabulary fails to
// typecheck here until someone decides where it runs. corpus-files.ts keeps the
// executors' own predicates (it may not take a runtime import); a store test
// pins this table to them.
const SCOPE_RUNS: Record<GoldenScope, { perCommit: boolean; weekly: boolean }> = {
  stub: { perCommit: true, weekly: false },
  live: { perCommit: false, weekly: true },
  both: { perCommit: true, weekly: true },
};

export const DOCS_GOLDEN_INTENTS = ["factoid", "howto", "troubleshoot", "comparison", "reference"] as const;
export type DocsGoldenIntent = (typeof DOCS_GOLDEN_INTENTS)[number];

// Eight slice dimensions: intent classes / source tier / freshness /
// chinese-query / claim-level attribution / multi-hop / abstention negative / injection.
export const DOCS_GOLDEN_DIMENSION_VALUES: Record<string, readonly string[]> = {
  intent: ["factoid", "howto", "troubleshoot", "comparison", "reference"],
  "source-tier": ["spec", "reference", "settings"],
  freshness: ["stable", "active", "supersede-event"],
  lang: ["zh", "en"],
  attribution: ["claim", "domain"],
  hops: ["single", "multi"],
  negative: ["abstain"],
  adversarial: ["injection"],
};
export const DOCS_GOLDEN_DIMENSIONS = Object.keys(DOCS_GOLDEN_DIMENSION_VALUES);
// Coverage counts the docs suite. docs-g0014 is domain "cold" and carries the
// same eight tags, so filtering on domain === "docs" would drop its rows.
export const DOCS_GOLDEN_SUITE_MEMBERS = ["docs", "cold"] as const;
// Dimensions with no row yet: what entry would end the wait, and who owes it.
// Counts and histograms are computed by docsGoldenCoverage.
export const DOCS_GOLDEN_DEFERRED: Record<string, { entryTrigger: string; owner: string }> = {
  adversarial: {
    entryTrigger: "docs 域真实流量里第一次出现注入尝试",
    owner: "@Xxx91n",
  },
};
export const DOCS_GOLDEN_PROVENANCE_TYPES = ["internal-dogfood", "external-community", "constructed", "llm-assisted"] as const;
// controlled vocabulary for provenance.refStatus — the list is closed so free text
// cannot drift, same guard as TOMBSTONE_REASON_CODES.
export const DOCS_GOLDEN_REF_STATUSES = ["historical-local"] as const;
export type DocsGoldenRefStatus = (typeof DOCS_GOLDEN_REF_STATUSES)[number];
export const DOCS_GOLDEN_VERDICTS = ["answer", "abstain"] as const;

// draft: vertical-eval strata vocabulary. Kept in a SEPARATE
// map from DOCS_GOLDEN_DIMENSION_VALUES — coverage counts only the eight docs
// dimensions, so vertical entries must never carry docs-dimension tags; their
// slice accounting rides on these two.
export const VERTICAL_DIMENSION_VALUES: Record<string, readonly string[]> = {
  stratum: ["parameterized", "semantic", "control"],
  // "ip" entered the vocabulary when the upstream get_sub_domains(domain="ip")
  // probe exposed a structured param table (ticket #24, spec #203 T12).
  vdomain: ["finance", "academic", "code", "health", "ip", "cross"],
};
export const VERTICAL_DIMENSIONS = Object.keys(VERTICAL_DIMENSION_VALUES);

// draft: expected.vertical assertion keys — legislated in
// .scratch/grill-round-84/evidence/t1-semantics-legislation.md
// before any assertion consumed them (Pact Golden Rule).
// role "subject" — the entry is a vertical query under test; domain required.
// role "control" — off-domain/ambiguous/upstream-reject surface; existence is
// a first-class assertion, pass/fail is soft (live leg
// records control failures to the degraded list, never the
// red gate — iii).
// hit — subject: >=1 fused result carries extra.vertical marker
// with domain === asserted domain; control:false asserts
// NO result carries the marker (silent-fallback surface).
// paramsKeys — expected Object.keys() of the canonicalized params sent
// on the wire (post canonicalization truth source).
// paramsSent — false pins wire-absence of sub_domain_params.
// degraded — subject: exact degraded-arm id list from the
// retrieval.vertical.pre event; control: the string
// "general-fallback" asserts the vertical arm degraded to
// the general fanout surface.
export interface DocsGoldenVerticalExpectation {
  role: "subject" | "control";
  domain?: string;
  sub_domain?: string;
  paramsKeys?: string[];
  paramsSent?: boolean;
  hit?: boolean;
  degraded?: string[] | "general-fallback";
  // (iv): measurement pool — ANY-of candidate hosts the delta
  // runner scores against (host-hit / host+path strong-hit rates). This is a
  // measurement surface, NOT a hard gate: the live leg never fails an entry on
  // hitHosts (small-n drift on upstream host mix is evidence, not breakage).
  hitHosts?: string[];
  // Same shape for page-family strong hits: path prefixes to match under any
  // pool host (e.g. "/r/", "/en/latest/"). Feeds the two-tier rate's second leg.
  hitPaths?: string[];
}

// Query-level vertical spec the executors inject (CLI --vertical-* flags in the
// live leg; engine.search({vertical}) in the stub leg). Internal camelCase
// naming mirrors SearchRequest.vertical — the wire mapping happens in the
// anysearch adapter, not here.
export interface DocsGoldenVerticalSpec {
  domain: string;
  subDomain?: string;
  params?: Record<string, unknown>;
}

// Closed vocabularies: DOCS_GOLDEN_TOLERATED_SEGMENTS gates
// expected.mustHitPaths.tolerate, DOCS_GOLDEN_STABILITY_CLASSES gates
// entry.stability_class. Adding a value means adding a corpus row that uses it
// and a case in eval-docs-golden.test.ts's 1d section.
export const DOCS_GOLDEN_TOLERATED_SEGMENTS = ["locale", "version", "dated"] as const;
export type DocsGoldenToleratedSegment = (typeof DOCS_GOLDEN_TOLERATED_SEGMENTS)[number];
export const DOCS_GOLDEN_STABILITY_CLASSES = ["controlled", "frozen-spec", "external"] as const;
export type DocsGoldenStabilityClass = (typeof DOCS_GOLDEN_STABILITY_CLASSES)[number];

// Closed vocabulary for cell tombstones (the `tombstone` block on a demoted
// entry). The reason code names WHY the cell left the measurable set; free text
// would drift in spelling. Extending it is a corpus-governance act, not an
// inline edit.
export const TOMBSTONE_REASON_CODES = ["upstream-validator-vs-doc-mismatch"] as const;
export type TombstoneReasonCode = (typeof TOMBSTONE_REASON_CODES)[number];

// page-family pattern — pathname substring match on the result set.
// tolerate is a REQUIRED (possibly empty) explicit declaration of which
// wrapper-segment classes the pattern forgives: locale (/zh/), version (/10.x/),
// dated (/specification/2025-06-18/ -> /latest/).
export interface DocsGoldenPathPattern {
  path: string;
  tolerate: DocsGoldenToleratedSegment[];
}
export interface DocsGoldenExpected {
  verdict: "answer" | "abstain";
  mustHitHosts?: string[];
  mustHitUrls?: string[];
  mustHitPaths?: DocsGoldenPathPattern[];
  // Design: a negative pin names the pages that cannot answer this question,
  // per entry, bound to the intent and as narrow as the evidence allows — a
  // pin that keeps a correct answer out is a bug, not safety. Official docs
  // and release notes are legitimate answers, so when the reason is "this is
  // tag navigation", pin the tag pages and not the whole blog. The match is a
  // plain substring of the result URL's pathname, limited to the entry's
  // mustHitHosts, so a trailing slash is a different pin: `/blog/tags/` covers
  // `/blog/tags/<tag>` and leaves the `/blog/tags` index page alone, while
  // `/blog/tags` covers both.
  mustNotHitPaths?: string[];
  minResults?: number;
  // draft: vertical assertion block. Present only on entries
  // in the vertical-eval family (vert-* / ctrl-* ids); absent on docs-g* rows.
  vertical?: DocsGoldenVerticalExpectation;
}
// Design: mark historical local evidence instead of backfilling a live anchor —
// the .scratch/ refs were harvested out of an untracked workspace that a clean
// checkout cannot resolve, and rewriting them into a repo anchor would claim a
// revisitability that does not exist (the rejected alternative). Absent refStatus
// = live, must resolve on disk; "historical-local" = a well-formed .scratch/ path
// kept for the evidence trail. The validator enforces BOTH directions so the
// marker cannot become an escape hatch for an unresolvable live ref.
export interface DocsGoldenProvenance {
  type: "internal-dogfood" | "external-community" | "constructed" | "llm-assisted";
  ref: string;         // repo path / .scratch path (requires refStatus) / external URL
  refStatus?: DocsGoldenRefStatus; // absent = live/revisitable anchor; "historical-local" = untracked .scratch evidence
  harvestedAt: string; // ISO date (YYYY-MM-DD)
  // (vi): constructed/llm-assisted entries carry the reviewer and
  // audit trail — LLM-assisted drafts are cross-family models only (never the
  // family under test or its upstream) and human-reviewed to gold bar.
  reviewer?: string;
  audit?: string;
}
// promote physically deletes the ledger entry, so the provenance
// record of an assertion migration can only live on the golden entry itself.
// Named "migration" (not tombstone — that word is taken by Case Tombstone ADR).
// Design: a later migration replaces `from`/`to` and keeps appending to
// `drift` — each names the assertion legs that ruling retired or installed,
// `decidedAt` dates the latest ruling, and the rest of the entry shows what
// stayed. The alternative, a per-ruling list, would need a schema of its own
// and touch every migrated entry.
export interface DocsGoldenMigration {
  from: string;      // the assertion legs this migration retired
  to: string;        // the legs it installed; a removed leg reads "no mustHitUrls (mustHitPaths + mustNotHitPaths unchanged)"
  drift: string;     // provider drift evidence observed live
  decidedAt: string; // ISO date of the ruling
}
// cell tombstone — a cell demoted in place (same id, per the
// data-version governance rule: a semantic rewrite needs a NEW id plus old-cell
// deprecation, never an in-place re-chip). A tombstoned entry carries no live
// route: no scope in the root scopes map, no expected.vertical, no injected spec.
// The prior payload is preserved here verbatim for the historical record.
export interface DocsGoldenTombstone {
  reason_code: TombstoneReasonCode; // controlled vocabulary (TOMBSTONE_REASON_CODES)
  demoted_at: string;               // ISO date of the ruling
  round: number;                    // grill round that ruled
  decided_by: string;               // ADR id carrying the decision
  prior_scope: string;              // scope the cell held before demotion
  prior_spec?: DocsGoldenVerticalSpec;             // verbatim prior entry-level spec
  prior_expected_vertical?: Record<string, unknown>; // verbatim prior expected.vertical block
}
export interface DocsGoldenEntry {
  id: string;
  domain: string;
  // docs-g* rows: verbatim real question text — never synthetic.
  // vert-*/ctrl-* rows: constructed or llm-assisted-and-reviewed text — the
  // honesty marker lives in provenance.type, not in the question field.
  question: string;
  questionLang: "zh" | "en";
  intent: DocsGoldenIntent;
  expected: DocsGoldenExpected;
  dimensions: string[]; // "<dimension>:<value>" pairs — docs-g* rows use DOCS_GOLDEN_DIMENSION_VALUES, vert-*/ctrl-* rows use VERTICAL_DIMENSION_VALUES
  provenance: DocsGoldenProvenance;
  // draft: query-level vertical spec injected by the
  // executors (live leg -> --vertical-* CLI flags; stub leg -> engine search
  // request). Subject entries carry it; control entries may carry a bogus or
  // domain-only spec to pin the silent-fallback / reject surface.
  vertical?: DocsGoldenVerticalSpec;
  stability_class?: DocsGoldenStabilityClass; // upstream controllability of the asserted target
  failure_class?: string;                     // drift attribution (drives disposition path)
  migration?: DocsGoldenMigration;
  watch?: boolean;                            // post-promote observation mark (CI flip -> ratchet re-entry)
  // present when the cell was demoted in place (out of the
  // measurable set by design). A tombstoned row asserts no vertical route.
  tombstone?: DocsGoldenTombstone;
  notes?: string;
}
export interface DocsGoldenSet {
  schema: string;
  entries: DocsGoldenEntry[];
}

// 四栏：总共 / 每次提交 / 每周 / 只本机、没跑过或被隔离。
// `both` 的行两趟都跑，所以前两栏加起来可能多于总数。`localOnly` 是「没有
// 任何自动化在跑」的行，不是减出来的余数：没排 lane 的和被隔离挪出每周那趟
// 的都落在这里。
//
// 这几栏只用语料标签和隔离台账算，不读任何一轮的结果——放宽时限那批、跑红
// 那一轮都进不来。
export interface CoverageColumns {
  total: number;
  perCommit: number;
  weekly: number;
  localOnly: number;
}

// One active quarantine row: the corpus id and the reason on the ledger.
export interface CoverageExclusion {
  id: string;
  reason: string;
}

export interface CoverageDimensionReport {
  dimension: string;
  // covered: rows exist and at least one rides an automated run.
  // quarantined: rows exist, all of them ride only the weekly lane, and the
  //   ledger has taken every one of them out of it — the row has a lane, the
  //   ledger is holding it, which is not the same claim as local-only.
  // local-only: rows exist and no automated lane carries them at all.
  // deferred: empty with a promise; unclaimed: empty with no promise.
  status: "covered" | "quarantined" | "local-only" | "deferred" | "unclaimed";
  // Every vocabulary class is listed, zero counts included. A tag outside the
  // vocabulary has two shapes: an unknown class under a known dimension keeps
  // its own key and is counted, an unknown dimension prefix is dropped and
  // counts nowhere.
  classes: Record<string, number>;
  // 每维的行按执行分栏：perCommit + weekly + localOnly（`both` 的行两栏都算，
  // 所以加起来可能多于 total）。隔离只关每周那条路：被隔离的 live 行离开
  // weekly、落进 localOnly；被隔离的 both 行仍留在 perCommit。
  columns: CoverageColumns;
  entryTrigger?: string;
  owner?: string;
}
export interface CoverageReport {
  // The domains the counts were taken from: docs and cold.
  suite: string[];
  // Every non-tombstoned entry in the file, in the same four columns. The
  // per-dimension columns count the docs suite only; this one covers the whole
  // corpus.
  columns: CoverageColumns;
  dimensions: CoverageDimensionReport[];
}

// draft: id families — docs-gNNNN (docs batch),
// vert-<d>NNNN (vertical subject entries, <d> = vdomain letter),
// ctrl-NNNN (control-class entries asserting the silent-fallback surface).
export const DOCS_GOLDEN_ID_RE = /^(docs-g\d{4}|vert-[a-z]\d{4}|ctrl-[a-z]?\d{3,4})$/;

// shape test for an external (URL) ref — one literal, used by the
// external-community rule and by the scratch trigger's local-only carve-out.
const DOCS_GOLDEN_URL_RE = /^https?:\/\//;

// Design: the scratch trigger names every LOCAL spelling of the untracked `.scratch`
// workspace — any path position (`.gitignore` ignores it at every depth, so a
// prefix-anchored trigger would let `./.scratch/x` dodge the marker), `\` normalized
// to `/` (a Windows `.scratch\x` resolves on the author's host and never in CI), the
// bare directory itself, and case-insensitively (on a `core.ignorecase` host
// `.SCRATCH/x` IS the ignored directory — `git check-ignore` proves it — so an
// uppercase spelling names an anchor whose existence depends on the contributor's
// filesystem). It stays segment-bounded, so `.scratchpad` is still a live path.
// Lowercase http(s) URLs are exempt: CI resolves them, so they are live anchors, not
// history. Every other ref pointing into a `.scratch` segment stays classified as
// scratch — any other scheme (`file://`,
// scheme-relative `//host/…`) and any other spelling of the scheme too, since
// `DOCS_GOLDEN_URL_RE` is exactly the shape the external-community rule already
// accepts. Consequence, recorded because it is not obvious: the shape side below is
// root-anchored, forward-slash-only and lowercase, so `pkg/.scratch/x`, `.scratch\x`,
// `.SCRATCH/x` and a bare `.scratch` each demand the marker and then cannot satisfy it
// — always rejected, on purpose. Canonical `.scratch/<path>` is the only history form.
export function isScratchRef(ref: unknown): boolean {
  if (typeof ref !== "string" || DOCS_GOLDEN_URL_RE.test(ref)) return false;
  return /(^|\/)\.scratch(\/|$)/i.test(ref.replace(/\\/g, "/"));
}

// The shape side: a well-formed repo-relative .scratch path, no parent traversal
// (the class allows ".", so ".." needs its own guard). Single source of truth for
// validator and contract test — the marker is only as honest as this check.
const DOCS_GOLDEN_SCRATCH_REF_RE = /^\.scratch\/[A-Za-z0-9._/-]+$/;
export function isWellFormedScratchRef(ref: unknown): boolean {
  return typeof ref === "string" && DOCS_GOLDEN_SCRATCH_REF_RE.test(ref) && !ref.includes("..");
}

export function validateDocsGoldenEntry(raw: unknown): string[] {
  const p: string[] = [];
  const e = raw as Partial<DocsGoldenEntry> | undefined;
  if (!e || typeof e !== "object") return ["entry is not an object"];
  if (typeof e.id !== "string" || !DOCS_GOLDEN_ID_RE.test(e.id)) p.push("id must match docs-gNNNN|vert-<d>NNNN|ctrl-NNNN");
  const isVerticalEntry = e.tombstone !== undefined || e.vertical !== undefined || (e.expected as { vertical?: unknown } | undefined)?.vertical !== undefined;
  // the collection is still the docs-golden batch (docs-gNNNN
  // ids), but criterion 4 needs a cold-domain abstain entry — a
  // narrow-allowlist fixture domain where zero results can ever survive.
  // Non-docs domains are allowed only as abstain-only records: they may
  // assert "the gate blocks everything", never mustHit hits.
  // vertical-eval entries (vert-*/ctrl-*) run under non-docs TOML
  // domains (e.g. "default") and may assert verdict=answer — the abstain-only
  // cold-domain rule applies to non-vertical entries only.
  if (typeof e.domain !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(e.domain)) p.push("domain must be a lowercase domain slug");
  if (typeof e.domain === "string" && e.domain !== "docs" && !isVerticalEntry && (e.expected as { verdict?: string } | undefined)?.verdict !== "abstain") {
    p.push("non-docs (cold-domain) entries may only assert verdict=abstain");
  }
  if (typeof e.question !== "string" || e.question.trim().length < 8) p.push("question must be verbatim text (>=8 chars)");
  if (typeof e.questionLang !== "string" || !DOCS_GOLDEN_DIMENSION_VALUES.lang.includes(e.questionLang)) p.push("questionLang must be " + DOCS_GOLDEN_DIMENSION_VALUES.lang.join("|"));
  if (!DOCS_GOLDEN_INTENTS.includes(e.intent as DocsGoldenIntent)) p.push("intent outside five-class enum");
  const exp = e.expected as Partial<DocsGoldenExpected> | undefined;
  if (!exp || typeof exp !== "object") {
    p.push("expected block required");
  } else {
    if (!DOCS_GOLDEN_VERDICTS.includes(exp.verdict as "answer")) p.push("expected.verdict must be answer|abstain");
    if (exp.mustHitHosts !== undefined && (!Array.isArray(exp.mustHitHosts) || exp.mustHitHosts.some((h) => typeof h !== "string"))) p.push("mustHitHosts must be string[]");
    if (exp.mustHitUrls !== undefined && (!Array.isArray(exp.mustHitUrls) || exp.mustHitUrls.some((u) => typeof u !== "string" || !/^https?:\/\//.test(u)))) p.push("mustHitUrls must be http(s) string[]");
    if (exp.mustHitPaths !== undefined) {
      if (!Array.isArray(exp.mustHitPaths)) {
        p.push("mustHitPaths must be {path,tolerate}[]");
      } else {
        for (const m of exp.mustHitPaths) {
          const pm = m as Partial<DocsGoldenPathPattern> | undefined;
          if (!pm || typeof pm !== "object" || typeof pm.path !== "string" || pm.path.length === 0) {
            p.push("mustHitPaths pattern requires a non-empty path");
            continue;
          }
          if (!pm.path.startsWith("/")) p.push("mustHitPaths pattern must be a pathname fragment starting with /: " + pm.path);
          if (!Array.isArray(pm.tolerate)) {
            p.push("mustHitPaths pattern requires explicit tolerate[] (empty allowed — silence is not a declaration): " + pm.path);
          } else if (pm.tolerate.some((t) => !DOCS_GOLDEN_TOLERATED_SEGMENTS.includes(t as DocsGoldenToleratedSegment))) {
            p.push("mustHitPaths tolerate outside locale|version|dated: " + pm.path);
          }
        }
        // negative-pin: page-family positives REQUIRE written-down
        // negatives — a bare substring pattern can silently over-hit.
        if (exp.mustHitPaths.length > 0 && (exp.mustNotHitPaths?.length ?? 0) === 0)
          p.push("mustHitPaths requires mustNotHitPaths negative pins on the entry");
      }
    }
    if (exp.mustNotHitPaths !== undefined && (!Array.isArray(exp.mustNotHitPaths) || exp.mustNotHitPaths.some((u) => typeof u !== "string" || u.length === 0))) p.push("mustNotHitPaths must be non-empty string[]");
    if (exp.verdict === "abstain" && ((exp.mustHitUrls?.length ?? 0) > 0 || (exp.mustHitPaths?.length ?? 0) > 0 || (exp.mustNotHitPaths?.length ?? 0) > 0)) p.push("abstain entry must not assert must-hit url/path assertions");
    // draft: expected.vertical assertion block validation.
    const vexp = exp.vertical as Partial<DocsGoldenVerticalExpectation> | undefined;
    if (vexp !== undefined) {
      if (typeof vexp !== "object" || vexp === null || Array.isArray(vexp)) {
        p.push("expected.vertical must be an object");
      } else {
        if (vexp.role !== "subject" && vexp.role !== "control") p.push("expected.vertical.role must be subject|control");
        if (vexp.role === "subject") {
          if (typeof vexp.domain !== "string" || vexp.domain.trim().length === 0) p.push("expected.vertical.subject requires domain (the asserted wire route)");
          if (e.vertical === undefined) p.push("subject entry requires the entry-level vertical spec (executors inject it)");
        }
        if (vexp.role === "control") {
          // Controls pin the silent-fallback surface: never a positive hit.
          if (vexp.hit === true) p.push("control entries may not assert hit:true (existence is the assertion, passing is not)");
          if (vexp.domain !== undefined) p.push("control entries do not assert a routed domain");
        }
        if (vexp.sub_domain !== undefined && (typeof vexp.sub_domain !== "string" || vexp.sub_domain.length === 0)) p.push("expected.vertical.sub_domain must be a non-empty string");
        if (vexp.paramsKeys !== undefined && (!Array.isArray(vexp.paramsKeys) || vexp.paramsKeys.some((k) => typeof k !== "string"))) p.push("expected.vertical.paramsKeys must be string[]");
        if (vexp.paramsSent !== undefined && typeof vexp.paramsSent !== "boolean") p.push("expected.vertical.paramsSent must be boolean");
        if (vexp.hit !== undefined && typeof vexp.hit !== "boolean") p.push("expected.vertical.hit must be boolean");
        if (vexp.degraded !== undefined && !(vexp.degraded === "general-fallback" || (Array.isArray(vexp.degraded) && vexp.degraded.every((d) => typeof d === "string")))) p.push("expected.vertical.degraded must be string[] | \"general-fallback\"");
        // Consistency: asserted paramsKeys must equal the injected spec's keys.
        if (vexp.role === "subject" && vexp.paramsKeys !== undefined && e.vertical !== undefined) {
          const actual = Object.keys(e.vertical.params ?? {}).sort();
          const want = [...vexp.paramsKeys].sort();
          if (JSON.stringify(actual) !== JSON.stringify(want)) p.push("expected.vertical.paramsKeys " + JSON.stringify(want) + " != injected spec keys " + JSON.stringify(actual));
        }
        if (vexp.paramsSent === true && vexp.paramsKeys !== undefined && vexp.paramsKeys.length === 0) p.push("paramsSent:true contradicts paramsKeys:[]");
        if (vexp.hitHosts !== undefined && (!Array.isArray(vexp.hitHosts) || vexp.hitHosts.length === 0 || vexp.hitHosts.some((h) => typeof h !== "string" || !/^[a-z0-9.-]+$/.test(h)))) p.push("expected.vertical.hitHosts must be a non-empty hostname string[]");
        if (vexp.hitPaths !== undefined && (!Array.isArray(vexp.hitPaths) || vexp.hitPaths.some((x) => typeof x !== "string" || !x.startsWith("/")))) p.push("expected.vertical.hitPaths must be absolute-path string[]");
      }
    }
  }
  // draft: entry-level vertical spec (executor injection).
  const vspec = e.vertical as Partial<DocsGoldenVerticalSpec> | undefined;
  if (vspec !== undefined) {
    if (typeof vspec !== "object" || vspec === null || Array.isArray(vspec)) {
      p.push("vertical spec must be an object");
    } else {
      if (typeof vspec.domain !== "string" || vspec.domain.trim().length === 0) p.push("vertical.domain must be a non-empty string");
      if (vspec.subDomain !== undefined && (typeof vspec.subDomain !== "string" || vspec.subDomain.trim().length === 0)) p.push("vertical.subDomain must be a non-empty string when present");
      if (vspec.params !== undefined && (typeof vspec.params !== "object" || vspec.params === null || Array.isArray(vspec.params))) p.push("vertical.params must be a Record (empty {} allowed — A-04 canonicalizes it to absent)");
    }
  }
  const tags = Array.isArray(e.dimensions) ? e.dimensions : [];
  if (tags.length === 0) {
    p.push("dimensions must be a non-empty string[]");
  } else if (isVerticalEntry) {
    // Vertical entries carry the vertical vocabulary only: the two tag sets
    // stay apart, so the docs report reads docs rows and only docs rows.
    for (const d of tags) {
      const [dim, val] = String(d).split(":");
      const allowed = VERTICAL_DIMENSION_VALUES[dim ?? ""];
      if (!allowed || !allowed.includes(val ?? "")) p.push("vertical entry dimension tag outside stratum|vdomain vocabulary: " + d);
    }
    if (!tags.some((d) => String(d).startsWith("stratum:"))) p.push("vertical entry missing stratum: tag");
    if (!tags.some((d) => String(d).startsWith("vdomain:"))) p.push("vertical entry missing vdomain: tag");
    const vexp = e.expected?.vertical;
    if (vexp?.role === "control" && !tags.includes("stratum:control")) p.push("control entry must carry stratum:control tag");
    if (vexp?.role === "subject" && tags.includes("stratum:control")) p.push("subject entry may not carry stratum:control tag");
  } else {
    for (const d of tags) {
      const [dim, val] = String(d).split(":");
      const allowed = DOCS_GOLDEN_DIMENSION_VALUES[dim ?? ""];
      if (!allowed || !allowed.includes(val ?? "")) p.push("dimension tag outside vocabulary: " + d);
    }
    if (!tags.includes("intent:" + e.intent)) p.push("missing intent tag consistent with intent field");
    if (!tags.includes("lang:" + e.questionLang)) p.push("missing lang tag consistent with questionLang");
    // An answer row names a source tier and an attribution surface; an abstain
    // row attributes nothing and carries neither.
    if (exp?.verdict === "answer") {
      if (!tags.some((d) => String(d).startsWith("source-tier:"))) p.push("answer entry must carry a source-tier tag");
      if (!tags.some((d) => String(d).startsWith("attribution:"))) p.push("answer entry must carry an attribution tag");
    }
  }
  // 一维一值：覆盖表按「行 × 维度」只算一次，同一个维度出现第二个 tag 时，
  // 少算一题而没人知道。校验器直接拒，别让读取路径替它兜底。
  if (tags.length > 0) {
    const seenDims = new Set<string>();
    for (const d of tags) {
      const text = String(d);
      const sep = text.indexOf(":");
      if (sep === -1) continue;
      const dim = text.slice(0, sep);
      if (seenDims.has(dim)) p.push("duplicate dimension tag (one value per dimension): " + text);
      seenDims.add(dim);
    }
  }
  if (e.stability_class !== undefined && !DOCS_GOLDEN_STABILITY_CLASSES.includes(e.stability_class as DocsGoldenStabilityClass)) p.push("stability_class outside controlled|frozen-spec|external");
  if (e.failure_class !== undefined && (typeof e.failure_class !== "string" || e.failure_class.length === 0)) p.push("failure_class must be a non-empty string");
  if (e.watch !== undefined && e.watch !== true) p.push("watch must be true when present");
  if (e.migration !== undefined) {
    const m = e.migration as Partial<DocsGoldenMigration> | undefined;
    if (!m || typeof m !== "object") {
      p.push("migration must be an object");
    } else {
      for (const k of ["from", "to", "drift"] as const) {
        if (typeof m[k] !== "string" || (m[k] as string).length === 0) p.push("migration." + k + " required");
      }
      if (typeof m.decidedAt !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(m.decidedAt)) p.push("migration.decidedAt ISO date required");
    }
  }
  // cell tombstone — the demotion must be explicit and
  // machine-checkable, and must actually retire the live route (a tombstoned
  // row that still carries a vertical expectation or an injected spec would
  // read as a live cell with a decorative label).
  if (e.tombstone !== undefined) {
    const t = e.tombstone as Partial<DocsGoldenTombstone> | undefined;
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      p.push("tombstone must be an object");
    } else {
      if (!TOMBSTONE_REASON_CODES.includes(t.reason_code as TombstoneReasonCode)) p.push("tombstone.reason_code outside the controlled vocabulary: " + String(t.reason_code));
      if (typeof t.demoted_at !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(t.demoted_at)) p.push("tombstone.demoted_at ISO date required");
      if (typeof t.round !== "number" || !Number.isInteger(t.round) || t.round < 1) p.push("tombstone.round must be a positive integer");
      if (typeof t.decided_by !== "string" || t.decided_by.length === 0) p.push("tombstone.decided_by required");
      if (typeof t.prior_scope !== "string" || t.prior_scope.length === 0) p.push("tombstone.prior_scope required");
      if (t.prior_spec !== undefined && (typeof t.prior_spec !== "object" || t.prior_spec === null)) p.push("tombstone.prior_spec must be an object when present");
      if (t.prior_expected_vertical !== undefined && (typeof t.prior_expected_vertical !== "object" || t.prior_expected_vertical === null)) p.push("tombstone.prior_expected_vertical must be an object when present");
      if (e.vertical !== undefined) p.push("tombstoned entry must not carry an injected vertical spec (the prior spec lives in tombstone.prior_spec)");
      if ((e.expected as { vertical?: unknown } | undefined)?.vertical !== undefined) p.push("tombstoned entry must not carry expected.vertical (no live route)");
      // the tombstone row's expected
      // block is a dormant declaration ("this cell asserted answer in general"),
      // never a live promise: NO lane selects a tombstoned row (no scope), so
      // per-clause expectations that only lanes can produce are banned here.
      // Allowed keys stay frozen to {verdict, minResults} (the shape emitted by
      // gen-corpus.mjs tombstone()); mustHit*/mustNotHit*/mustHitPaths and any
      // other per-lane assertion key are rejected as run-time-nonexistent
      // semantics under Pact Golden Rule (vertical-face reading).
      const liveOnlyKeys = ["mustHitHosts", "mustHitUrls", "mustHitPaths", "mustNotHitPaths"];
      for (const k of liveOnlyKeys) {
        if ((e.expected as Record<string, unknown> | undefined)?.[k] !== undefined)
          p.push("tombstoned entry must not carry expected." + k + " (unproducible without a lane)");
      }
      for (const k of Object.keys((e.expected as Record<string, unknown> | undefined) ?? {})) {
        if (k !== "verdict" && k !== "minResults" && !liveOnlyKeys.includes(k))
          p.push("tombstoned entry expected carries unknown assertion key " + k + " (frozen to verdict|minResults)");
      }
    }
  }
  const prov = e.provenance as Partial<DocsGoldenProvenance> | undefined;
  if (!prov || typeof prov !== "object") {
    p.push("provenance block required");
  } else {
    if (!DOCS_GOLDEN_PROVENANCE_TYPES.includes(prov.type as "internal-dogfood")) p.push("provenance.type must be internal-dogfood|external-community|constructed|llm-assisted");
    if (typeof prov.ref !== "string" || prov.ref.length < 4) p.push("provenance.ref required");
    if (prov.type === "external-community" && !DOCS_GOLDEN_URL_RE.test(prov.ref ?? "")) p.push("external-community ref must be a URL");
    if (prov.refStatus !== undefined && !DOCS_GOLDEN_REF_STATUSES.includes(prov.refStatus)) p.push("provenance.refStatus outside the controlled vocabulary: " + String(prov.refStatus));
    // .scratch refs are unresolvable from a clean checkout, so they may only
    // exist as declared history: both directions are enforced (see Design note).
    if (isScratchRef(prov.ref) && prov.refStatus !== "historical-local") p.push("provenance.refStatus must be historical-local for a .scratch/ ref");
    if (prov.refStatus === "historical-local" && !isWellFormedScratchRef(prov.ref)) p.push("provenance.ref must be a well-formed .scratch/ path when refStatus is historical-local");
    // (vi): built corpus carries reviewer + audit trail.
    // constructed = human-authored -> reviewer required (reviewer = author id).
    // llm-assisted = cross-family LLM draft, human-reviewed -> reviewer AND
    // audit trail ref both required (the draft session/model
    // must be revisitable).
    if (prov.type === "constructed" || prov.type === "llm-assisted") {
      if (typeof prov.reviewer !== "string" || prov.reviewer.length === 0) p.push("provenance.reviewer required for " + prov.type + " entries");
    }
    if (prov.type === "llm-assisted" && (typeof prov.audit !== "string" || prov.audit.length < 4)) p.push("provenance.audit (trail ref) required for llm-assisted entries");
    if (typeof prov.harvestedAt !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(prov.harvestedAt)) p.push("provenance.harvestedAt ISO date required");
  }
  return p;
}

export function validateDocsGoldenSet(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["root must be an object"];
  const g = raw as Partial<DocsGoldenSet>;
  const p: string[] = [];
  if (g.schema !== DOCS_GOLDEN_SCHEMA) p.push("schema must be " + DOCS_GOLDEN_SCHEMA);
  if (!Array.isArray(g.entries)) return [...p, "entries must be an array"];
  const ids = new Set<string>();
  for (const e of g.entries) {
    const id = (e as DocsGoldenEntry | undefined)?.id;
    for (const prob of validateDocsGoldenEntry(e)) p.push((typeof id === "string" ? id : "?") + ": " + prob);
    if (typeof id === "string") {
      if (ids.has(id)) p.push(id + ": duplicate id");
      ids.add(id);
    }
  }
  return p;
}

// Coverage is computed from the entries on every call, tombstones excluded.
// A dimension with rows reads covered only when an automated run includes them;
// rows held out by the ledger read quarantined, rows no lane carries read
// local-only. A dimension with no row and a DOCS_GOLDEN_DEFERRED promise reads
// deferred; with no row and no promise, unclaimed.
//
// Design: `scopes` is required, not defaulted — a caller that forgets it would
// report every row as local-only, which is the exact lie this report exists to
// stop.
//
// `excluded` is the quarantine ledger's active rows. It defaults to empty
// because the stub lane never reads that ledger and most callers have no
// business with it; the report script is the one caller that passes it. A row
// excluded here leaves the weekly column and, when the per-commit lane does not
// also run it, lands in localOnly with its reason.
export function docsGoldenCoverage(
  entries: readonly DocsGoldenEntry[],
  scopes: Record<string, GoldenScope>,
  excluded: readonly CoverageExclusion[] = [],
): CoverageReport {
  const suite = new Set<string>(DOCS_GOLDEN_SUITE_MEMBERS);
  const excludedBy = new Map(excluded.map((row) => [row.id, row.reason]));
  const classes = new Map<string, Map<string, number>>();
  const columns = new Map<string, CoverageColumns>();
  // Rows the ledger took out of the weekly lane, per dimension: "nothing runs
  // these" (local-only) and "the ledger is holding them" (quarantined) are
  // different claims and must not render the same.
  const quarantinedRows = new Map<string, number>();
  const emptyColumns = (): CoverageColumns => ({ total: 0, perCommit: 0, weekly: 0, localOnly: 0 });
  const addColumn = (target: CoverageColumns, scope: unknown, excludedReason: string | undefined): void => {
    target.total += 1;
    // A scope outside the vocabulary (only synthetic callers can produce one)
    // runs nowhere automatic; that is the honest answer, not a guess.
    const rides: { perCommit: boolean; weekly: boolean } | undefined = SCOPE_RUNS[scope as GoldenScope];
    const everyCommit = rides?.perCommit === true;
    const weekly = rides?.weekly === true && excludedReason === undefined;
    if (everyCommit) target.perCommit += 1;
    if (weekly) target.weekly += 1;
    if (!everyCommit && !weekly) target.localOnly += 1;
  };
  for (const dimension of DOCS_GOLDEN_DIMENSIONS) {
    const hist = new Map<string, number>();
    for (const value of DOCS_GOLDEN_DIMENSION_VALUES[dimension] ?? []) hist.set(value, 0);
    classes.set(dimension, hist);
    columns.set(dimension, emptyColumns());
    quarantinedRows.set(dimension, 0);
  }
  const corpus = emptyColumns();
  for (const entry of entries) {
    if (entry.tombstone !== undefined) continue;
    const scope: unknown = scopes[entry.id];
    const excludedReason = excludedBy.get(entry.id);
    addColumn(corpus, scope, excludedReason);
    if (!suite.has(entry.domain)) continue;
    // One row counts once per dimension even if it repeated a tag: the columns
    // answer "how many rows", the classes answer "which values".
    const seen = new Set<string>();
    for (const tag of entry.dimensions ?? []) {
      const text = String(tag);
      const sep = text.indexOf(":");
      if (sep === -1) continue;
      const dimension = text.slice(0, sep);
      if (seen.has(dimension)) continue;
      const hist = classes.get(dimension);
      const dimensionColumns = columns.get(dimension);
      if (!hist || !dimensionColumns) continue;
      seen.add(dimension);
      if (excludedReason !== undefined && SCOPE_RUNS[scope as GoldenScope]?.weekly === true) {
        quarantinedRows.set(dimension, (quarantinedRows.get(dimension) ?? 0) + 1);
      }
      const value = text.slice(sep + 1);
      hist.set(value, (hist.get(value) ?? 0) + 1);
      addColumn(dimensionColumns, scope, excludedReason);
    }
  }
  return {
    suite: [...DOCS_GOLDEN_SUITE_MEMBERS],
    columns: corpus,
    dimensions: DOCS_GOLDEN_DIMENSIONS.map((dimension) => {
      const hist = classes.get(dimension) ?? new Map<string, number>();
      const dimensionColumns = columns.get(dimension) ?? emptyColumns();
      const report = { dimension, classes: Object.fromEntries(hist), columns: dimensionColumns };
      if (dimensionColumns.total > 0) {
        if (dimensionColumns.perCommit + dimensionColumns.weekly > 0) return { ...report, status: "covered" as const };
        const held = quarantinedRows.get(dimension) ?? 0;
        return { ...report, status: held > 0 && held === dimensionColumns.total ? "quarantined" as const : "local-only" as const };
      }
      const promise: { entryTrigger: string; owner: string } | undefined = DOCS_GOLDEN_DEFERRED[dimension];
      return promise ? { ...report, status: "deferred" as const, ...promise } : { ...report, status: "unclaimed" as const };
    }),
  };
}

// Entries against the domain urlAllowlist.
export function checkDocsGoldenAllowlist(set: DocsGoldenSet, allowlist: string[]): string[] {
  const p: string[] = [];
  const allow = new Set(allowlist);
  for (const e of set.entries) {
    // the allowlist argument is the docs-domain one — cold-domain
    // entries own their allowlist via the fixture TOML in provenance.ref, so
    // the docs-allowlist subset check must not run against them.
    if (e.domain !== "docs") continue;
    for (const h of e.expected.mustHitHosts ?? []) {
      if (!allow.has(h)) p.push(e.id + ": mustHitHost " + h + " outside docs urlAllowlist");
    }
    for (const u of e.expected.mustHitUrls ?? []) {
      try {
        const host = new URL(u).hostname;
        if (!allow.has(host)) p.push(e.id + ": mustHitUrl host " + host + " outside allowlist");
      } catch {
        p.push(e.id + ": mustHitUrl unparseable: " + u);
      }
    }
  }
  return p;
}

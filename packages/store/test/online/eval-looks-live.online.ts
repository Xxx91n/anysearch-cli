// eval-looks golden executor — ONLINE live layer.
// Entries with scope live|both run through the REAL bundled ans bin
// (`node apps/cli/dist/index.js search --json`) — the shipped path, not a test
// double — with hard verdict/mustHitHosts/mustHitUrls/minResults assertions.
// Discovered only by `pnpm -C packages/store test:online` (glob *.online.ts);
// never on the ship-gate --offline path . Flaky live failures belong to
// the eval-quarantine.json ledger, not relaxed assertions.
// Skip policy: the bundled bin must exist and at least one provider key must be
// set — a silent zero-provider run would fake a pass, so we skip loudly instead.
//
// Behavior notes:
// - Quarantine classification uses the ledger's single implementation
//   (readQuarantine + activeIds).
// - Evidence mode (ANS_EVAL_EVIDENCE=1) executes quarantined entries instead of
//   skipping them. Each executed entry appends id / verdict / ISO timestamp /
//   run ref to ANS_EVAL_EVIDENCE_LOG (default .scratch/eval-evidence.log).
//   A run whose only failures are quarantined exits 0. A quarantined entry that is
//   red in two consecutive evidence runs prints RETIRE_CANDIDATE for reviewDue().
// - mustHitPaths/mustNotHitPaths add a page-family check: pathname substring
//   match, limited to the entry's mustHitHosts when declared.
// - watch:true entries print their post-promote observation mark.
//
// NOTE for evidence runs: invoke this file directly
// (`node --import tsx test/online/eval-looks-live.online.ts`) — under
// node --test the 180s/file timeout cannot fit a full quarantined sweep.

import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { readQuarantine, activeIds } from "../../src/eval/quarantine-ledger";
import { GOLDEN_FILE, isLiveScope } from "../../src/eval/corpus-files";
import { readGoldenFile } from "../../src/eval/golden-file";

let passed = 0, failed = 0, skipped = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const dist = join(root, "apps", "cli", "dist", "index.js");

const keyed = ["EXA_API_KEY", "TAVILY_API_KEY", "ANYSEARCH_API_KEY"].some((k) => !!process.env[k]);

const evidenceMode = process.env.ANS_EVAL_EVIDENCE === "1";
const runRef = process.env.ANS_EVAL_RUN_URL ?? "local:" + new Date().toISOString();
const evidenceLog = process.env.ANS_EVAL_EVIDENCE_LOG ?? join(root, ".scratch", "eval-evidence.log");

function searchJson(question: string, env: NodeJS.ProcessEnv, vertical?: { domain: string; subDomain?: string; params?: Record<string, unknown> }): any {
  const args = [dist, "search", question, "--json"];
  // Vertical entries ride the real --vertical-* flags, so the live leg exercises
  // the same config boundary a user types at.
  if (vertical) {
    args.push("--vertical-domain", vertical.domain);
    if (vertical.subDomain) args.push("--vertical-sub-domain", vertical.subDomain);
    if (vertical.params !== undefined) args.push("--vertical-params", JSON.stringify(vertical.params));
  }
  const r = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 60000 });
  if (r.error) return { __error: String(r.error) };
  try { return JSON.parse(r.stdout); } catch { return { __error: "unparseable stdout", __raw: (r.stdout ?? "").slice(-300), __code: r.status }; }
}

// Providers return schemeless URLs (e.g. "modelcontextprotocol.io/spec/...") —
// the engine tolerates them via the same https:// prefix before parsing.
// Hosts are compared www-normalized: the engine's own normalizeUrl strips the
// leading "www." for dedup, so the alias distinction is not load-bearing here.
function parseResultUrl(url: string): URL | null {
  try { return new URL(url.includes("://") ? url : "https://" + url); }
  catch { return null; }
}

function bareHost(h: string): string { return h.replace(/^www\./, ""); }

function hostHit(results: any[], host: string): boolean {
  const want = bareHost(host);
  return results.some((r) => {
    const h = parseResultUrl(r.url)?.hostname;
    return !!h && (bareHost(h) === want || bareHost(h).endsWith("." + want));
  });
}

function trimSlash(p: string): string { return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p; }
function urlHit(results: any[], url: string): boolean {
  let want: URL | null = null;
  try { want = new URL(url); } catch { return false; }
  const wp = trimSlash(want.pathname);
  const wantHost = bareHost(want.hostname);
  return results.some((r) => {
    const u = parseResultUrl(r.url);
    return !!u && bareHost(u.hostname) === wantHost && trimSlash(u.pathname) === wp;
  });
}

// page-family matchers. When the entry declares mustHitHosts the
// pattern must land on one of those hosts: the asserted product promise is
// "site X page family", not "any host with a /settings-shaped path".
function hostIn(u: URL, hosts: string[]): boolean {
  const h = bareHost(u.hostname);
  return hosts.some((w) => h === bareHost(w) || h.endsWith("." + bareHost(w)));
}
function pathHit(results: any[], pattern: string, hosts: string[]): boolean {
  return results.some((r) => {
    const u = parseResultUrl(r.url);
    return !!u && u.pathname.includes(pattern) && (hosts.length === 0 || hostIn(u, hosts));
  });
}
function pathMiss(results: any[], pattern: string, hosts: string[]): boolean {
  return !results.some((r) => {
    const u = parseResultUrl(r.url);
    return !!u && u.pathname.includes(pattern) && (hosts.length === 0 || hostIn(u, hosts));
  });
}

// Last recorded evidence record per id — consecutive-all-red detection
// input. allRed means the previous run failed every assertion (f>0 && p=0);
// a partial fail is not "全红".
interface EvidenceRecord { verdict: string; allRed: boolean }
function lastEvidenceVerdicts(file: string): Map<string, EvidenceRecord> {
  const last = new Map<string, EvidenceRecord>();
  if (!existsSync(file)) return last;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^EVIDENCE (\S+) (pass|fail) \S+ \S+ p=(\d+) f=(\d+)/.exec(line);
    if (m) last.set(m[1] as string, { verdict: m[2] as string, allRed: +(m[4] as string) > 0 && +(m[3] as string) === 0 });
  }
  return last;
}

function main() {
  if (!existsSync(dist)) {
    console.log("SKIP eval-looks live: apps/cli/dist/index.js missing (run pnpm --filter @anysearch-cli/cli build)");
    return;
  }
  if (!keyed) {
    console.log("SKIP eval-looks live: no provider key set (EXA_API_KEY/TAVILY_API_KEY/ANYSEARCH_API_KEY)");
    return;
  }

  // Read the corpus only after both SKIP branches: a broken or missing
  // eval-golden.json must not turn a lane that should skip into a red run.
  const golden = readGoldenFile(join(root, GOLDEN_FILE));
  const scopes = golden.scopes;
  const entries = golden.entries.filter((e) => isLiveScope(scopes[e.id]));
  assert(entries.length > 0, "live slice non-empty (got " + entries.length + ")");
  // Baseline asserts can never be quarantine-attributable.
  let nonQuarFailed = failed;

  // active-quarantined entries are reported, not
  // silently skipped — the quarantine mark is policy, the TTL clock lives in
  // eval-quarantine.json. Classification = the ledger's single implementation.
  const qPath = join(root, "packages", "store", "eval-quarantine.json");
  const quarantined = new Set<string>(activeIds(readQuarantine(qPath), new Date().toISOString()));
  const priorVerdicts = evidenceMode ? lastEvidenceVerdicts(evidenceLog) : new Map<string, EvidenceRecord>();

  // Cold-domain fixture dir for entries whose domain has no shipped toml.
  // One arm on purpose. exa and tavily take the allowlist as includeDomains and
  // can answer with zero arrivals; with several arms one failure next to a
  // zero-hit arm classifies as `empty`, so the live lane would be a coin flip.
  // One arm removes both the failure and the multi-arm interaction, and the
  // gate stage stays unpinned — "pre" and "post" are both abstains here; the
  // deterministic gate coverage lives in the stub golden
  // (packages/kernel/test/eval-looks-stub.test.ts).
  const coldDir = mkdtempSync(join(tmpdir(), "ans-looks-cold-"));
  writeFileSync(join(coldDir, "cold.toml"), [
    'name = "cold"', 'description = "eval-looks live cold fixture (narrow domain)"',
    '[settings]', 'language = "TypeScript"', 'depth = "docs"',
    '[skills]', 'active = ["search"]',
    '[sources]', 'enabled = ["anysearch"]', 'urlAllowlist = ["nonexistent.invalid"]',
    '[rag]', 'adapter = "none"',
  ].join("\n"));

  for (const e of entries) {
    const isQuar = quarantined.has(e.id);
    if (isQuar && !evidenceMode) { console.log("QUARANTINED " + e.id + " (eval-quarantine.json active; TTL clock running)"); continue; }
    if (isQuar) console.log("EVIDENCE-RUN " + e.id + " (quarantined — executing for evidence)");
    if (e.watch === true) console.log("WATCH " + e.id + " (post-promote watch — a CI flip re-enters quarantine via the ratchet)");
    const p0 = passed, f0 = failed;
    let skippedThis = false;
    // A leftover ANS_PROVIDERS cuts arms from every live leg: the cold fixture
    // then has zero arms and the engine throws before any verdict ("No providers
    // registered"), and an answer leg can come back missing a host. Both would
    // read as a retrieval regression instead of a shell leftover.
    const env: NodeJS.ProcessEnv = { ...process.env, ANS_DOMAIN: e.domain, ANS_PROVIDERS: "" };
    if (e.domain === "cold") {
      env.ANS_DOMAINS_DIR = coldDir;
      // The TOML allowlist is the only authority: an ambient ANS_URL_ALLOWLIST
      // would let a result survive and turn this abstain into an answer.
      env.ANS_ALLOW_ENV_OVERRIDE = "0";
    }
    const j = searchJson(e.question, env, e.vertical);
    assert(!j.__error, e.id + " ran (" + (j.__error ?? "ok") + ")");
    if (!j.__error) {
      if (e.expected.verdict === "abstain") {
        // A live lane measures retrieval, not provider health: an arm that died
        // (`failed`) or was cut off by the engine's deadline (`cancelled`) is the
        // environment, not a regression. Skip it the way a missing key skips, and
        // keep the skip out of the evidence log — a skip must never read as a pass.
        if (j.outcome === "failed" || j.outcome === "cancelled") {
          skipped++;
          skippedThis = true;
          console.log("SKIPPED " + e.id + " (" + (j.outcome === "failed" ? "provider outage" : "arm cut off by the deadline") + ": providersFailed " + JSON.stringify(j.providersFailed ?? []) + ", providersCancelled " + JSON.stringify(j.providersCancelled ?? []) + ")");
        } else {
          assert(j.abstain?.abstain === true, e.id + " abstain marker (got " + JSON.stringify(j.abstain) + ")");
          assert(j.abstain?.reason === "domain_filter_empty", e.id + " reason domain_filter_empty (got " + j.abstain?.reason + ")");
          assert(j.results.length === 0, e.id + " zero results (got " + j.results.length + ")");
          assert(j.outcome === "abstain", e.id + " outcome abstain (got " + j.outcome + ")");
          if (e.domain === "cold") {
            // A refusal with a dead arm would be an `empty`, so an empty failed
            // list is what says the single arm really answered.
            assert((j.providersFailed ?? []).length === 0, e.id + " the single arm answered (providersFailed " + JSON.stringify(j.providersFailed) + ")");
          }
        }
      } else {
        assert(!j.abstain, e.id + " answer verdict has no abstain marker");
        assert(j.results.length >= (e.expected.minResults ?? 1), e.id + " minResults " + (e.expected.minResults ?? 1) + " (got " + j.results.length + ")");
        for (const h of e.expected.mustHitHosts ?? [])
          assert(hostHit(j.results, h), e.id + " mustHitHost " + h + " present in results");
        for (const u of e.expected.mustHitUrls ?? [])
          assert(urlHit(j.results, u), e.id + " mustHitUrl " + u + " present in results");
        const hosts: string[] = e.expected.mustHitHosts ?? [];
        for (const m of e.expected.mustHitPaths ?? [])
          assert(pathHit(j.results, m.path, hosts), e.id + " mustHitPath " + m.path + " present in results (tolerate " + (m.tolerate ?? []).join("/") + ")");
        for (const n of e.expected.mustNotHitPaths ?? [])
          assert(pathMiss(j.results, n, hosts), e.id + " mustNotHitPath " + n + " absent from results");
      }
      // expected.vertical assertion surface (live leg).
      // hit rides on the fused results' extra.vertical marker; control entries
      // pin the silent-fallback surface — see degraded handling below.
      const vexp = e.expected?.vertical;
      if (vexp !== undefined) {
        const marked = j.results.filter((r: any) => r.extra?.vertical !== undefined);
        if (vexp.role === "subject") {
          if (vexp.hit === true) {
            assert(marked.some((r: any) => r.extra.vertical.domain === vexp.domain), e.id + " verticalHit: result carries extra.vertical.domain=" + vexp.domain);
            if (vexp.sub_domain !== undefined) {
              assert(marked.some((r: any) => r.extra.vertical.subDomain === vexp.sub_domain), e.id + " verticalHit: marker carries subDomain=" + vexp.sub_domain);
            }
          }
        }
        if (vexp.hit === false) {
          assert(marked.length === 0, e.id + " no result carries extra.vertical (silent-fallback surface stays clean)");
        }
        if (vexp.degraded === "general-fallback") {
          // The vertical arm produced no marked results; the general fanout
          // still answers, and that the results exist is the whole assertion.
          assert(j.results.length >= 1, e.id + " general-fallback: results exist");
        }
      }
    }
    if (skippedThis) continue;
    const ePass = passed - p0, eFail = failed - f0;
    // iii: control entries' failures walk the degraded list,
    // never the red gate — existence is a first-class assertion, passing is
    // not. Failures are reclassified out of the red counter and logged.
    const isControl = e.expected?.vertical?.role === "control";
    if (isControl && eFail > 0) {
      failed -= eFail;
      console.log("CONTROL-DEGRADED " + e.id + " (control arm assertions failed -> degraded list, not the red gate; f=" + eFail + ")");
    }
    if (evidenceMode) {
      const line = "EVIDENCE " + e.id + " " + (eFail > 0 ? "fail" : "pass") + " " + new Date().toISOString() + " " + runRef + " p=" + ePass + " f=" + eFail;
      console.log(line);
      try {
        mkdirSync(dirname(evidenceLog), { recursive: true });
        appendFileSync(evidenceLog, line + "\n");
      } catch (err) {
        console.error("evidence log append failed: " + String(err));
      }
      // Consecutive all-red → retire candidate for reviewDue(): BOTH this run
      // and the previous evidence record must be fully red (zero assertions
      // passed) — a partial fail is not "全红". Quarantined entries only.
      const prior = priorVerdicts.get(e.id);
      if (isQuar && eFail > 0 && ePass === 0 && prior?.allRed === true)
        console.log("RETIRE_CANDIDATE " + e.id + " (consecutive all-red evidence runs)");
    }
    if (!isQuar && eFail > 0) nonQuarFailed += eFail;
  }

  rmSync(coldDir, { recursive: true, force: true });
  console.log("--- eval-looks live executor: " + passed + " passed, " + failed + " failed" + (skipped ? ", " + skipped + " skipped" : "") + " ---");
  if (failed > 0) {
    if (evidenceMode && nonQuarFailed === 0) {
      console.log("EVIDENCE-ONLY-FAILURES: every red assertion belongs to a quarantined entry — exit overridden to 0");
      return;
    }
    process.exit(1);
  }
}
main();

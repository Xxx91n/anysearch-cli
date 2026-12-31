#!/usr/bin/env node
// scripts/ship-gate.mjs
//
// — Release smoke gate (blocking).
// — Node stdlib plus the product's better-sqlite3 (resolved from packages/store) for schema checks.
// — asserts version lockstep against the root package.json version, plus the published engines.node floor.
// — Ponytail floor: no execa / chalk; no new external packages.
//
// Steps:
// 1. task parity + version lockstep + static rg assertions
// 2. domain schema validation
// 3. turbo check / test / build (fails fast)
// 4. pnpm pack into a temp dir
// 4b. built MCP dist import graph — HTTP-only deps stay in the lazy HTTP chunk (#1130)
// 5. Install produced tarballs into a fresh tmp prefix and verify the `ans`
// bin lands on disk (napi-rs style "release verify install" pattern).
// 6. T0 smoke probe
// 7. memory eval harness gate
// 8. Spawn the plugin MCP server over stdio and assert InitializeResult.
// 9. fail-open boot: server must answer initialize with no anysearch backend.
//
// Flags:
// --skip-matrix Skip cross-OS tgz install (CI runs the matrix instead).
// --skip-turbo Skips step 3 (turbo) only; pack/install/smoke still run. CI passes
//   it on ubuntu/windows, where check-build already ran the same suite (#882).
// --quick Skips step 3 (turbo) and step 5 (install); author edit loop.
//
// ponytail: single spawn per check, sequential. Concurrency is a CI concern.

import { PROBE_CLEANUP_FAILED } from "./probe-process.mjs";
import { runGateScript } from "./gate-script.mjs";
import { entryTargetsOf, targetProblem } from "./entry-targets.mjs";
import { protocolLeaks } from "./packed-manifest.mjs";
import { assertNoDocGuardLeaks } from "./doc-guard-leak.mjs";
import { verifyInstalledProduct } from "./verify-installed-product.mjs";
import { spawn, spawnSync } from "node:child_process";
import { readGainLedger, writeGainLedger, applyTier, applyResolution, mustFail, WARN_STREAK_LIMIT } from "./gain-ledger.mjs";
import { evalIntegrityCheck, SHIP_OVERRIDE_REASON_CODES } from "./eval-integrity-contract.mjs";
import { GOLDEN_FILE, goldenShapeProblems, isLiveScope } from "./golden-shape.mjs";
import { checkQuarantineRatchet } from "./quarantine-ratchet.mjs";
import { discoverAllLocalActions, classifyLocalUsesRef, resolveYaml } from "./check-workflows.mjs";
// stripComments is a heuristic, not a full tokenizer; it handles common
// keyword regex literals but not every JS edge.
import { stripComments } from "./strip-comments.mjs";
import { checkBridgeStdoutTree } from "./bridge-stdout-check.mjs";
import { checkMcpDistGraph } from "./mcp-dist-graph.mjs";
import { isWithinRoot } from "./repo-path.mjs";
import { dshPlaneMissing } from "./dsh-plane-anchors.mjs";
import { LANES } from "./ci-changes.mjs";
import { ansDbPath } from "./ans-home.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// do NOT hardcode ".cmd". The standalone pnpm that pnpm/setup@v2
// installs on CI ships pnpm.exe (no pnpm.cmd), while a corepack/npm install
// ships pnpm.cmd. Bare "pnpm" lets cmd.exe resolve either via PATHEXT.
const PNPM = "pnpm";

const PKG_DIRS = [
  "packages/kernel",
  "packages/embedding",
  "packages/store",
  "packages/retriever",
  "apps/cli",
  "apps/mcp",
  "apps/plugin",
  "apps/dsh-plugin",
];

// MCP server entry (ans-mcp bin). Step 5 spawns this over stdio.
const MCP_MAIN = "apps/mcp/dist/index.js";

const ANSI = process.stdout.isTTY
  ? { green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", reset: "\x1b[0m" }
  : { green: "", red: "", yellow: "", reset: "" };

// — L1 evidence JSON persistence: collect every report entry
// in-memory, write to .ship-gate/report.json at the end of main().
const reportEntries = [];
let currentStep = null; // filled by reportStep()
function reportStep(name) {
  currentStep = name;
  reportEntries.push({ step: name, started_at: new Date().toISOString(), results: [] });
}

/** @param {"pass"|"fail"|"skip"|"warn"|"info"} kind @param {string} msg */
function report(kind, msg) {
  if (currentStep) {
    const top = reportEntries[reportEntries.length - 1];
    if (top && top.step === currentStep) {
      top.results.push({ kind, msg, at: new Date().toISOString() });
    }
  }
  const badge =
    kind === "pass" ? `${ANSI.green}[pass]${ANSI.reset}`
      : kind === "fail" ? `${ANSI.red}[fail]${ANSI.reset}`
        : kind === "skip" ? `${ANSI.yellow}[skip]${ANSI.reset}`
          : kind === "warn" ? `${ANSI.yellow}[warn]${ANSI.reset}`
            : `${ANSI.yellow}[info]${ANSI.reset}`;
  process.stdout.write(`${badge} ${msg}\n`);
}

/** Run a command and let stdio inherit; exit non-zero on failure. */
function run(cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    stdio: opts.stdio ?? "inherit",
    // ponytail: `shell: true` only on Windows so pnpm.cmd resolves; argv is
    // still passed as an array so no real shell parsing happens on POSIX.
    // Explicit opts.shell=false bypasses the wrapper — used for native binaries (e.g. bsdtar)
    // whose flags are mangled when routed through cmd.exe on Windows.
    shell: opts.shell ?? (process.platform === "win32"),
    env: { ...process.env, ...opts.env },
  });
  return new Promise((resolve, reject) => {
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code ?? signal}`));
    });
    child.on("error", reject);
  });
}

// — write Layer-1 evidence JSON. Best-effort, fail-open (must not
// crash ship-gate when running on a read-only FS or before first mkdir).
function flushReportEntries(exitKind) {
  try {
    const dir = path.join(ROOT, ".ship-gate");
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      schema: "anysearch/ship-gate-report@1",
      finished_at: new Date().toISOString(),
      exit: exitKind,
      entries: reportEntries,
    };
    fs.writeFileSync(path.join(dir, "report.json"),
      JSON.stringify(payload, null, 2)
    );
  } catch (e) {
    // Fail-open — stderr, not stdout, so stdio purity contract holds.
    process.stderr.write(
      "ship-gate: report.json write failed: " + String(e && e.message) + "\n"
    );
  }
}

function fail(msg) {
  flushReportEntries("fail");
  report("fail", msg);
  process.exit(1);
}

function failUnverifiable(msg) {
  flushReportEntries("unverifiable");
  report("fail", msg);
  process.exit(2);
}

/** Every manifest-declared entry must be safe and exist inside the tarball. */
function assertTargetsExist(pkgDir, file, entries) {
  for (const { field, target } of entries) {
    const problem = targetProblem(target);
    if (problem) fail(`${file}: ${field} ${problem}: ${target}`);
    if (!fs.existsSync(path.join(pkgDir, target))) {
      fail(`${file}: ${field} target missing in tarball: ${target}`);
    }
  }
}

// A YAML parser that resolves but does not load is "cannot verify" (exit 2), not
// a red gate: resolveYaml throws for a broken package, and the throw would land
// in the top-level catch and read as exit 1.
function requireYaml() {
  try {
    return resolveYaml(ROOT);
  } catch (err) {
    failUnverifiable("YAML parser resolves but does not load — " + String(err?.message ?? err));
  }
}

// (supersedes 's raw spawn): layered verification object.
// (a) ANS_DB_PATH explicitly set but the file is missing -> misconfiguration -> fail (fail-closed);
// (b) a consumable db exists (ANS_DB_PATH or the ~/.ans default) -> consumed track;
// (c) neither -> gate-built track: chain-gate-fixture.ts materializes .ship-gate/chain-gate.db
// through the real SqliteSessionStore write path, verified via an explicit --db argument.
// Pass requires exit 0 AND JSON verdict "PASSED" (CVE-2025-25204 lesson); gate-built track
// additionally requires chainedRows >= 1 — an empty chain must not render green (Sigstore:
// absent evidence must fail-closed; "empty gate must be loud"). The skip ledger
// is retained as defense-in-depth for the remaining exit-2 surface.
function stepAccessChainVerify() {
  const verifyScript = path.join(ROOT, "scripts", "verify-access-events.mjs");
  const ledgerPath = path.join(ROOT, ".ship-gate", "access-chain-skip-ledger.json");
  const readLedger = () => { try { return JSON.parse(fs.readFileSync(ledgerPath, "utf8")); } catch { return { schema: "anysearch/access-chain-skip-ledger@1", consecutiveWarn: 0, history: [] }; } };
  const writeLedger = (l) => { fs.mkdirSync(path.dirname(ledgerPath), { recursive: true }); fs.writeFileSync(ledgerPath, JSON.stringify(l, null, 2)); };
  let object;
  let dbArgs = [];
  const explicitDb = process.env.ANS_DB_PATH;
  if (explicitDb !== undefined) {
    if (!explicitDb || !fs.existsSync(explicitDb)) fail("ANS_DB_PATH is set but the database does not exist: " + explicitDb + " — misconfiguration, fail-closed");
    object = "consumed";
  } else if (fs.existsSync(ansDbPath())) {
    object = "consumed";
  } else {
    object = "gate-built";
    const fx = spawnSync(process.execPath, ["--import", "tsx", path.join(ROOT, "scripts", "chain-gate-fixture.ts")], {
      cwd: path.join(ROOT, "packages", "store"), stdio: ["ignore", "pipe", "pipe"], env: process.env,
    });
    const fxOut = String(fx.stdout ?? "").trim().split("\n").pop() ?? "";
    if (fx.status !== 0 || !fxOut) fail("chain-gate fixture build failed (exit" + fx.status + "): " + String(fx.stderr ?? "").trim().slice(0, 300));
    dbArgs = ["--db", fxOut];
  }
  const res = spawnSync(process.execPath, [verifyScript, ...dbArgs], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: process.env,
  });
  const out = String(res.stdout ?? "").trim().split("\n").pop() ?? "";
  let parsed = null;
  try { parsed = JSON.parse(out); } catch { /* non-JSON output -> cannot satisfy double-check */ }
  if (res.status === 0 && parsed && parsed.verdict === "PASSED" && (object !== "gate-built" || (parsed.chainedRows ?? 0) >= 1)) {
    const l = readLedger(); l.consecutiveWarn = 0; l.history.push({ at: new Date().toISOString(), result: "pass", object }); writeLedger(l);
    report("pass", "access-events chain verified (object=" + object + ", exit 0 + verdict PASSED" + (object === "gate-built" ? ", chainedRows=" + parsed.chainedRows + " non-vacuous" : "") + "): " + out.slice(0, 160));
    return;
  }
  if (res.status === 2) {
    const l = readLedger(); l.consecutiveWarn += 1; l.history.push({ at: new Date().toISOString(), result: "skip-no-db", object }); writeLedger(l);
    if (l.consecutiveWarn >= 3) fail("access-chain verify skip streak" + l.consecutiveWarn + " >= 3 — forced human review: node scripts/gain-warn-resolve.mjs --decision stay-warn --note access-chain-no-db --ledger" + ledgerPath + " (discipline)");
    report("skip", "access-chain verifier: no database resolved — explicit skip, ledger streak" + l.consecutiveWarn + "/3");
    return;
  }
  fail("access-events chain verification failed (object" + object + ", exit" + res.status + (res.status === 0 ? ", verdict" + (parsed && parsed.verdict) : "") + "): " + out + (res.stderr ? " stderr: " + String(res.stderr).trim().slice(0, 300) : ""));
}

// ---------------------------------------------------------------------------
// Step 1 — static rg assertions
// ---------------------------------------------------------------------------
const gateDeps = { root: ROOT, fail, failUnverifiable, report, stderr: process.stderr };

function stepStaticAssertions() {
  report("info", "step 1: task parity + version lockstep + static assertions");
  // task-parity runs first — turbo skip-if-absent masks missing check/test scripts.
  runGateScript("scripts/task-parity.mjs", "task parity", "task parity: check/test implemented in all packages", gateDeps);

  // 1a. version lockstep: scripts/check-version-lockstep.mjs is the only implementation (also run in CI).
  runGateScript("scripts/check-version-lockstep.mjs", "version lockstep", "version lockstep: workspace + inline versions match the root package.json", gateDeps);
  // Design: bump-time rules run beside lockstep on the release smoke — check-version-rules shares release-tag's strict SemVer judge with sync-version.
  runGateScript("scripts/check-version-rules.mjs", "version rules", "version rules: root version is strict SemVer and has its CHANGELOG section", gateDeps);

  // 1b. dual-era: kernel and retriever must both export
  const kernelExports = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/kernel/package.json"), "utf8")
  ).exports ?? {};
  if (!kernelExports["."]) fail("packages/kernel missing top-level export");

  // 1c. tool registry barrel must register all five tools (search_web / research_web /
  // recall_memory / query_knowledge / ans_chat)
  const toolsIndex = fs.readFileSync(path.join(ROOT, "apps/mcp/src/tools/index.ts"),
    "utf8"
  );
  const tools = ["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"];
  for (const t of tools) {
    if (!toolsIndex.includes(`"${t}"`) && !toolsIndex.includes(`'${t}'`)) {
      fail(`apps/mcp/src/tools/index.ts missing tool "${t}"`);
    }
  }
  report("pass", `tool registry wires ${tools.length} ans_* tools`);

  // 1d: stdout purity — apps/mcp/src (except apps/mcp/src/bridge) and
  // packages/kernel/src must not write stdout. Plugin hooks write stdout by
  // contract; status.ts prints its report once and index.ts prints --version
  // once. The bridge is checked below.
  const stdoutAllowed = new Map([
    ["apps/mcp/src/status.ts", "process.stdout.write(text)"],
    ["apps/mcp/src/index.ts", "process.stdout.write(PKG_VERSION + \"\\n\")"],
  ]);
  const BRIDGE_DIR = "apps/mcp/src/bridge";
  const SOURCE_EXTS = /\.(ts|mts|cts)$/;
  const relPath = (p) => path.relative(ROOT, p).split(path.sep).join("/");
  let rootReal = path.resolve(ROOT);
  try {
    rootReal = fs.realpathSync(ROOT);
  } catch {
    // Walk with the resolved path when ROOT cannot be canonicalized.
  }
  const walkSourceFiles = (abs, onError) => {
    const files = [];
    const stack = [abs];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      let real;
      try {
        real = fs.realpathSync(cur);
      } catch (error) {
        onError(`${relPath(cur)} — cannot resolve directory: ${error.message}`);
        continue;
      }
      if (!isWithinRoot(rootReal, real)) {
        onError(`${relPath(cur)} — symlink points outside the repository`);
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch (error) {
        onError(`${relPath(cur)} — cannot read directory: ${error.message}`);
        continue;
      }
      for (const e of entries) {
        const p = path.join(cur, e.name);
        let isDir = e.isDirectory();
        let isFile = e.isFile();
        if (e.isSymbolicLink()) {
          try {
            const target = fs.statSync(p);
            isDir = target.isDirectory();
            isFile = target.isFile();
          } catch (error) {
            onError(`${relPath(p)} — broken symlink: ${error.message}`);
            continue;
          }
        }
        if (isDir) stack.push(p);
        else if (isFile && SOURCE_EXTS.test(e.name)) files.push(p);
      }
    }
    return files;
  };
  const dirty = [];
  for (const dir of ["apps/mcp/src", "packages/kernel/src"]) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    const walkErrors = [];
    for (const p of walkSourceFiles(abs, (message) => walkErrors.push(message))) {
      const rel = relPath(p);
      if (rel.startsWith(BRIDGE_DIR + "/")) continue;
      let realFile;
      try {
        realFile = fs.realpathSync(p);
      } catch (error) {
        dirty.push(`${rel} — cannot resolve file: ${error.message}`);
        continue;
      }
      if (!isWithinRoot(rootReal, realFile)) {
        dirty.push(`${rel} — symlink points outside the repository`);
        continue;
      }
      let src;
      try {
        src = fs.readFileSync(realFile, "utf8");
      } catch (error) {
        dirty.push(`${rel} — cannot read file: ${error.message}`);
        continue;
      }
      const allowed = stdoutAllowed.get(rel);
      if (allowed) {
        const parts = src.split(allowed);
        if (parts.length > 2) dirty.push(`${rel} — allowed stdout literal repeated`);
        src = parts.join("");
      }
      const re = /(console\.(log|info|warn|error)|process\.stdout\.(write|dir))\b/g;
      let m;
      while ((m = re.exec(src))) {
        dirty.push(`${rel} — ${m[0]}`);
      }
    }
    for (const message of walkErrors) dirty.push(message);
  }
  if (dirty.length) {
    fail(
      `stdout purity violation in product sources:\n  - ${dirty.join("\n  - ")}\n` +
      ": MCP server must emit MCP protocol frames only on stdout. " +
      "Use process.stderr.write / console.error redirected to stderr."
    );
  }
  report("pass", "no console.log | stdout.write in apps/mcp/src (excluding bridge) + packages/kernel/src");

  // 1d-bridge: the bridge may write stdout only as JSON-RPC frames.
  {
    const bridgeCheck = checkBridgeStdoutTree(ROOT, BRIDGE_DIR);
    if (bridgeCheck.violations.length) {
      fail(
        `bridge stdout purity violation:\n  - ${bridgeCheck.violations.join("\n  - ")}\n` +
        "the bridge writes JSON-RPC frames only on stdout; use process.stderr.write for logs."
      );
    } else {
      report(
        "pass",
        `bridge stdout writes JSON-RPC frames only (${bridgeCheck.writeSites} write site${bridgeCheck.writeSites === 1 ? "" : "s"})`,
      );
    }
  }

  // Design: source-text occurrence counts are not gate assertions — the same
  // count can land on one schema while another stays open. The real per-tool
  // check lives in packages/kernel/test/tool-schemas.test.ts (step 3 below)
  // and on the wire in apps/mcp/test/sdk-v2-schema.test.ts.
  // 1f.: attribution module exists with required exports.
  {
    const attPath = path.join(ROOT, "packages/kernel/src/attribution.ts");
    if (!fs.existsSync(attPath)) fail("packages/kernel/src/attribution.ts missing");
    const att = fs.readFileSync(attPath, "utf8");
    const required = ["export function tokenize", "export function buildAttributionReport", "export function deriveGapRequests", "export function classifyClaim", "export function attachAttribution"];
    for (const req of required) {
      if (!att.includes(req)) fail("attribution.ts missing export: " + req);
    }
    report("pass", "attribution module exports present");
  }

  // Design: per-schema closure and enum checks move to runtime assertions in
  // packages/kernel/test/attribution.test.ts ("attribution schema closure") —
  // counting source markers here could all land on one schema and still pass.
  // 1h.: IR contract — FusedEnvelope.attribution field must be declared before it is consumed.
  {
    const contractPath = path.join(ROOT, "packages/retriever/src/contract.ts");
    const cSrc = fs.readFileSync(contractPath, "utf8");
    if (!cSrc.includes("attribution?: AttributionReport")) {
      fail("FusedEnvelope missing attribution?: AttributionReport field");
    }
    report("pass", "FusedEnvelope.attribution declared");
  }

  // Design: dual-channel attribution moves to a runtime assertion over the
  // registered handlers in apps/mcp/test/failure-semantics.test.ts (section 12)
  // — the source-count here could not see which channel actually carried the report.
  {

    // 1i-fusion.: fusion governance static assertions (r118 impl).
    // Registry wiring: three split 60s are consumed from FUSION_REGISTRY at their single
    // decision points; rrf.ts carries no implicit k default.
    {
      const regSrc = fs.readFileSync(path.join(ROOT, "packages", "retriever", "src", "fusion-registry.ts"), "utf8");
      if (!regSrc.includes("anysearch/fusion-registry@1")) fail("fusion-registry.ts missing schema marker");
      const wiring = [
        ["packages/store/src/memory-fusion.ts", "FUSION_REGISTRY.k_fusion.memory"],
        ["packages/store/src/fts5.ts", "FUSION_REGISTRY.k_fusion.memory"],
        ["packages/kernel/src/engine.ts", "FUSION_REGISTRY.k_fusion.web"],
        ["packages/store/src/eval/runner.ts", "FUSION_REGISTRY.ror_window"],
        ['packages/store/src/memory-fusion.ts', 'registryWeight("memory", "fts")'],
        ["packages/kernel/src/engine.ts", "FUSION_REGISTRY.weights.web"],
        ["packages/retriever/src/fusion-registry.ts", "armAbsentSemantics"],
      ];
      for (const [rel, needle] of wiring) {
        if (!fs.readFileSync(path.join(ROOT, rel), "utf8").includes(needle)) {
          fail(rel + " not wired to" + needle + " (registry drift)");
        }
      }
      const rrfSrc = fs.readFileSync(path.join(ROOT, "packages", "retriever", "src", "rrf.ts"), "utf8");
      if (/k\s*=\s*60/.test(rrfSrc)) fail("rrf.ts still carries an implicit k=60 default");
      report("pass", " fusion-registry wiring: k split registered, no implicit default");

      // score_kind discipline: common provenance shape present; no bare fused score on
      // NormalizedResult (fused score is a rank_fusion signal only).
      const contractSrc = fs.readFileSync(path.join(ROOT, "packages", "retriever", "src", "contract.ts"), "utf8");
      const nrStart = contractSrc.indexOf("export interface NormalizedResult");
      const nrEnd = contractSrc.indexOf("export interface ProviderEnvelope");
      if (nrStart < 0 || nrEnd < 0) fail("contract.ts NormalizedResult block not found");
      const nrBlock = contractSrc.slice(nrStart, nrEnd);
      if (/^\s*score\s*[:=]/m.test(nrBlock)) fail("NormalizedResult carries a bare score field");
      if (!contractSrc.includes('scoreKind: "rank_fusion"')) fail("contract.ts missing rank_fusion scoreKind");
      const engSrc = fs.readFileSync(path.join(ROOT, "packages", "kernel", "src", "engine.ts"), "utf8");
      if (!engSrc.includes("SCORE_KIND")) fail("engine.ts missing score_kind provenance annotation");
      const memSrc = fs.readFileSync(path.join(ROOT, "packages", "store", "src", "memory-fusion.ts"), "utf8");
      if (!memSrc.includes("SCORE_KIND")) fail("memory-fusion.ts missing score_kind provenance annotation");
      report("pass", " score_kind discipline: no bare fused score on NormalizedResult");
    }

    // 1j.: entity-relation layer static assertions.
    {
      const relPath = path.join(ROOT, "packages/store/src/relation.ts");
      if (!fs.existsSync(relPath)) fail("1j: packages/store/src/relation.ts missing");
      const rel = fs.readFileSync(relPath, "utf8");
      for (const tok of ["PREDICATES", "EDGE_PATTERN_ROWS", "extractRelations", "parseLlmTriples", "RELATION_RULES_VERSION"])
        if (!rel.includes(tok)) fail("1j: relation.ts missing" + tok);
      const sql = fs.readFileSync(path.join(ROOT, "packages/store/src/schema.sql"), "utf8");
      for (const tok of ["IF NOT EXISTS edges", "idx_edges_active_triple", "edge_patterns", "rules_version"])
        if (!sql.includes(tok)) fail("1j: schema.sql missing" + tok);
      const ss = fs.readFileSync(path.join(ROOT, "packages/store/src/session-store.ts"), "utf8");
      for (const tok of ["relationArmRows", "backfillRelations", "relationTelemetry"])
        if (!ss.includes(tok)) fail("1j: session-store.ts missing" + tok);
      const fusionSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/memory-fusion.ts"), "utf8");
      if (!fusionSrc.includes('label: "relation"')) fail("1j: memory-fusion.ts missing the fifth-arm label (RRF extraArms wiring)");
      const cliRel = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/relation.ts"), "utf8");
      if (!cliRel.includes("backfill-relations")) fail("1j: CLI relation command missing backfill-relations");
      report("pass", " entity-relation layer: relation module + edges schema + store hooks + fifth-arm label + CLI present");
    }
    // 1n.: consolidation + forgetting layer static assertions.
    {
      const conPath = path.join(ROOT, "packages/store/src/consolidate.ts");
      if (!fs.existsSync(conPath)) fail("1n: packages/store/src/consolidate.ts missing");
      const con = fs.readFileSync(conPath, "utf8");
      for (const tok of ["decideOp", "THETA_DUP", "scanArchiveCandidates", "undoArchive", "applyArchive"])
        if (!con.includes(tok)) fail("1n: consolidate.ts missing" + tok);
      // The write pipeline lives in its own module. Assert the shape of the
      // main transaction, not a string that also appears in the collision
      // re-check: both transactions start the same way, so the count is what
      // says the commit path is still there.
      const conRunPath = path.join(ROOT, "packages/store/src/consolidate-run.ts");
      if (!fs.existsSync(conRunPath)) fail("1n: packages/store/src/consolidate-run.ts missing");
      const conRun = fs.readFileSync(conRunPath, "utf8");
      const beginCount = conRun.split('db.exec("BEGIN IMMEDIATE")').length - 1;
      if (beginCount < 2) fail("1n: consolidate-run.ts has " + beginCount + " BEGIN IMMEDIATE exec(s); want the resolution and the commit transaction");
      for (const tok of [
        "export async function consolidateMemoryRun(",
        "const commit = (): void => {",
        "for (const w of writes) w();",
        'db.exec(dryRun ? "ROLLBACK" : "COMMIT")',
        "run.commit()",
      ])
        if (!conRun.includes(tok)) fail("1n: consolidate-run.ts missing " + tok);
      const sql2 = fs.readFileSync(path.join(ROOT, "packages/store/src/schema.sql"), "utf8");
      for (const tok of ["semantic_memories", "archive_log", "archived INTEGER NOT NULL DEFAULT 0"])
        if (!sql2.includes(tok)) fail("1n: schema.sql missing" + tok);
      const ss2 = fs.readFileSync(path.join(ROOT, "packages/store/src/session-store.ts"), "utf8");
      for (const tok of ["consolidateMemory", "scanArchive", "undoArchive", "archived = 0", "semanticTelemetry"])
        if (!ss2.includes(tok)) fail("1n: session-store.ts missing" + tok);
      const kinit = fs.readFileSync(path.join(ROOT, "packages/kernel/src/llm-init.ts"), "utf8");
      if (!kinit.includes('LlmEndpointKind') || !kinit.includes("ANS_LLM_API_KEY")) fail("1n: kernel llm-init.ts missing three-endpoint wiring (LlmEndpointKind/ANS_LLM_API_KEY)");
      report("pass", " consolidation/forgetting layer: schema + consolidate module + store wiring + kernel 3-endpoint init present");

      // 1o. Phase-3 CLI: consolidate command + memory forget + durable DB path wiring.
      {
        const conCli = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/consolidate.ts"), "utf8");
        // #260: the fidelity gate now travels inside the shared consolidation
        // seam (kernel/consolidation.ts), so the CLI's own static markers are
        // the seam builder and the shared scope rule.
        for (const tok of ["createLlmSession", "createConsolidationSeams", "resolveDbPath", "consolidateMemory", "resolveConsolidateScope", "--dry-run"])
          if (!conCli.includes(tok)) fail("1o: apps/cli consolidate.ts missing" + tok);
        const conSeam = fs.readFileSync(path.join(ROOT, "packages/kernel/src/consolidation.ts"), "utf8");
        for (const tok of ["createConsolidationSeams", "classifyClaim", "costBasis"])
          if (!conSeam.includes(tok)) fail("1o: kernel consolidation.ts missing" + tok);
        // #975: the durable-path wiring moved from apps/cli/src/db.ts into the
        // shared host assembly; the tripwire follows it so it keeps guarding
        // "the CLI and MCP pass a real dbPath", not a file that no longer wires.
        const hostEngine = fs.readFileSync(path.join(ROOT, "packages/kernel/src/host-engine.ts"), "utf8");
        if (!/const dbPath = opts\.db === "durable" \? resolveDbPath\(host\.env\) : undefined;/.test(hostEngine)
          || !/createEngine\(\s*opts\.domain\s*,\s*\{[\s\S]*?\bdbPath\b/.test(hostEngine)
          || !/ensureOwnerOnlyDb\(dbPath, host\.env\)/.test(hostEngine)) {
          fail("1o: host-engine.ts does not pass resolveDbPath(host.env) as createEngine's dbPath");
        }
        const memCli = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/memory.ts"), "utf8");
        for (const tok of ["scanArchive", "applyArchive", "undoArchive", "--undo"])
          if (!memCli.includes(tok)) fail("1o: memory.ts forget subcommand missing" + tok);
        const idx = fs.readFileSync(path.join(ROOT, "apps/cli/src/index.ts"), "utf8");
        if (!idx.includes("runConsolidate") || !idx.includes('"consolidate"')) fail("1o: index.ts missing consolidate registration");
        const comp = fs.readFileSync(path.join(ROOT, "packages/kernel/src/composition.ts"), "utf8");
        if (!comp.includes("ansDurableDbPath(env)")) fail("1o: kernel composition missing durable DB path");
        if (!comp.includes('const dbPath = opts.dbPath ?? ":memory:";')) fail("1o: kernel composition missing :memory fallback");
        report("pass", " Phase-3 CLI: consolidate + forget + durable DB path present");
      }
    }
  }

  // 1j.: CLI --json purity — single JSON document on stdout, no decorative chars in this file.
  {
    const cli = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/search.ts"), "utf8");
    // Tripwires only: the subprocess test owns the actual stdout bytes.
    const stdoutWrites = cli.match(/process\.stdout\.write\(/g) ?? [];
    if (stdoutWrites.length !== 1) fail("1j: only one direct process.stdout.write allowed in CLI search");
    if (!cli.includes("serializeCliSearchReport(")) fail("1j: CLI --json serializer missing");
    if (/[✓✗~═─]/.test(cli)) fail("decorative glyphs in CLI search (belong to kernel renderAttributionText only)");
    report("pass", "CLI search calls the serializer and has one direct stdout write (bytes proven by the CLI test)");
  }

  // 1k. ghost-reference guard: renderer must dedupe sources before numbering.
  {
    const att = fs.readFileSync(path.join(ROOT, "packages/kernel/src/attribution.ts"), "utf8");
    if (!att.includes("seen.add(e.url)")) fail("1k: renderAttributionText lacks URL dedupe (ghost-reference risk)");
    report("pass", "attribution renderer dedupes source URLs");
  }

  // 1l.: access_events tamper-evidence verifier — fail-closed at step 1.
  // exit 1 -> ship red; exit 2 (no database) -> explicit skip + WARN ledger
  // (3-streak escalation reuses the discipline).
  stepAccessChainVerify();

  // 1s. / +: dsh thin-bundle
  // churn lint. The adapter is a zero-runtime-dep bundle — @deepseek-ai/*
  // may live ONLY in devDependencies (type-level compile-time churn
  // alarm). Any @deepseek-ai/* leaking into a runtime dep field =
  // fail-closed. Bundle contract fields asserted too: publish-ready ESM,
  // dsh.bundle.patch declaration. topology: cordis.patch.yml inserts
  // the plugin row ONLY (the mcp-anysearch bridge row is retired — its
  // presence is a regression), and src/index.ts carries the native tool
  // plane (five ans_* names + ctx.tools.register + kernel schema SSOT).
  {
    const pkgPath = path.join(ROOT, "apps", "dsh-plugin", "package.json");
    if (!fs.existsSync(pkgPath)) fail("apps/dsh-plugin/package.json missing");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const leaked = Object.keys(pkg[field] ?? {}).filter((d) => d.startsWith("@deepseek-ai/"));
      if (leaked.length) {
        fail("churn lint: @deepseek-ai/* in" + field + ": " + leaked.join(", ") + " — runtime deps stay zero; types live in devDependencies only");
      }
    }
    if (pkg.private !== false) fail("/: apps/dsh-plugin must be publish-ready (private:false)");
    const pubCfg = pkg.publishConfig ?? {};
    if (pubCfg.access !== "public" || pubCfg.provenance !== true) fail("apps/dsh-plugin publishConfig must be {access:public, provenance:true} — pre-publish path");
    if (pkg.type !== "module") fail("apps/dsh-plugin must ship type:module (ESM lib)");
    if (pkg.dsh?.bundle?.patch !== "./cordis.patch.yml") fail("package.json dsh.bundle.patch must point at./cordis.patch.yml");
    if (pkg.name !== "@anysearch-cli/dsh-plugin") fail("package.json name must stay @anysearch-cli/dsh-plugin");
    for (const f of ["lib", "cordis.patch.yml"]) {
      if (!(pkg.files ?? []).includes(f)) fail("package.json files must include " + f);
    }
    const patch = fs.readFileSync(path.join(ROOT, "apps", "dsh-plugin", "cordis.patch.yml"), "utf8");
    for (const tok of ["insert:", "anysearch-dsh-plugin"]) {
      if (!patch.includes(tok)) fail("cordis.patch.yml missing " + tok);
    }
    // the bridge row is retired — a live mcp-anysearch row returning
    // is a regression (comment-level mentions documenting the retirement are ok).
    {
      const bridgeRowLive = patch.split("\n").some((l) => l.trimStart().startsWith("- id: mcp-anysearch") || /^\s*id:\s*mcp-anysearch/.test(l));
      if (bridgeRowLive) fail("cordis.patch.yml re-introduced a live mcp-anysearch row — bridge retired");
      const idx = stripComments(fs.readFileSync(path.join(ROOT, "apps", "dsh-plugin", "src", "index.ts"), "utf8"));
      // The five names are derived from the kernel table, so the literal ans_*
      // strings no longer live here. The dsh test pins the five registrations
      // and their budgets; this gate checks code only, so comments cannot
      // satisfy an anchor.
      const missing = dshPlaneMissing(idx);
      if (missing.length) fail("dsh-plugin native tool plane missing " + missing.join(", ") + " in src/index.ts");
    }
    report("pass", "/ dsh-plugin churn lint: zero runtime deps, publish-ready ESM bundle, plugin-only patch row, native ans_* plane wired");
  }

  // 1m. +: fusion ablation, paraphrase
  // fixture contract, web provider ledger, and override governance must
  // exist as source-level gates. Ship-gate verifies the verifier instead of
  // only checking a reason-code token.
  {
    const runnerSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/runner.ts"), "utf8");
    for (const tok of ["computeArmDeltas", "NON_ANCHOR_MEMORY_ARMS", "armDeltas", "maxLexicalOverlap"])
      if (!runnerSrc.includes(tok)) fail("runner missing" + tok);
    const gateSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/gate.ts"), "utf8");
    for (const tok of ["evaluateWeakestLink", "minHarm", "betaCorrection"])
      if (!gateSrc.includes(tok)) fail("gate missing" + tok);
    const goldenSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/golden-cases.ts"), "utf8");
    for (const tok of ["paraphraseTier", "PARAPHRASE_MAX_LEXICAL_OVERLAP", "lexicalOverlap", "assertParaphraseSlice"])
      if (!goldenSrc.includes(tok)) fail("golden-cases missing" + tok);
    const engineSrc = fs.readFileSync(path.join(ROOT, "packages/kernel/src/engine.ts"), "utf8");
    for (const tok of ["buildWebProviderLedger", "webProviderLedger"])
      if (!engineSrc.includes(tok)) fail("engine missing webProviderLedger");
    if (gateSrc.includes("webProviderLedger")) fail("violated: memory gate must never read web provider ledger");
    const coreSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/override-core.ts"), "utf8");
    for (const tok of ["deriveOverrideEpoch", "postmortemDeadline", "decideOverrideGovernance", "parseShipOverridePostmortem"])
      if (!coreSrc.includes(tok)) fail("override core missing" + tok);
    const ledgerSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/override-ledger.ts"), "utf8");
    for (const tok of ["parseShipOverrideLedger", "hashOverrideEntry", "withShipOverrideLedgerLock"])
      if (!ledgerSrc.includes(tok)) fail("override ledger missing" + tok);
  }

  // 1n.: domain filter + abstain marker must exist
  // as source-level contracts, and the golden corpus (eval-golden.json) must
  // carry the three anchors this block asserts (c1 must-abstain / c2 paired
  // must-hit / c4 cold-domain zero-result); c3 stub-provider degradation lives
  // in packages/store/test/eval-docs-golden.test.ts.
  {
    const contractSrc = fs.readFileSync(path.join(ROOT, "packages/retriever/src/contract.ts"), "utf8");
    for (const tok of ["includeDomains", "domainFilterSupported", "domain_filter_empty"])
      if (!contractSrc.includes(tok)) fail("retriever contract missing" + tok);
    const engineSrc62 = fs.readFileSync(path.join(ROOT, "packages/kernel/src/engine.ts"), "utf8");
    for (const tok of ["adjudicateUrlPolicy", "retrieval.domain_filter.pre", "retrieval.domain_filter.post", "anysearch.outcome"])
      if (!engineSrc62.includes(tok)) fail("engine missing" + tok);
    for (const [file, tok] of [
      ["apps/cli/src/commands/search.ts", "--fail-on-abstain"],
      ["apps/cli/src/commands/search-render.ts", "formatAbstainLine"],
    ]) {
      if (!fs.readFileSync(path.join(ROOT, file), "utf8").includes(tok)) fail("CLI abstain surface missing " + tok + " in " + file);
    }
    const mcpSrc = fs.readFileSync(path.join(ROOT, "apps/mcp/src/tools/search-web.tool.ts"), "utf8");
    if (!mcpSrc.includes("abstain")) fail("MCP search_web missing abstain structuredContent");
    let evalGoldenText;
    try {
      evalGoldenText = fs.readFileSync(path.join(ROOT, GOLDEN_FILE), "utf8");
    } catch (err) {
      fail(GOLDEN_FILE + ": cannot read: " + (err.code ?? err.message));
    }
    let evalGolden;
    try {
      evalGolden = JSON.parse(evalGoldenText);
    } catch (err) {
      fail(GOLDEN_FILE + ": invalid JSON: " + err.message);
    }
    // Shape checks live in scripts/golden-shape.mjs, shared with the backfill.
    // fail() exits, so report every problem in one call instead of stopping at
    // the first one.
    const shapeProblems = goldenShapeProblems(evalGolden);
    if (shapeProblems.length > 0) fail(GOLDEN_FILE + " " + shapeProblems.join("; "));
    // Vocabulary mirroring is pinned by value in
    // packages/store/test/eval-golden-vocab-parity.test.ts, which runs in step 3;
    // --quick skips that step, so a quick gate does not check it.
    // Anchor lookup covers every entry, not only the live slice: the c1 abstain
    // anchor lives in the stub lane.
    const ge = evalGolden.entries;
    if (!ge.some((e) => e.domain === "docs" && e.expected?.verdict === "abstain"))
      fail("c1: no docs-domain abstain golden entry");
    if (!ge.some((e) => e.domain === "docs" && e.expected?.verdict === "answer" && (e.expected?.mustHitHosts?.length ?? 0) > 0))
      fail("c2: no paired must-hit golden entry");
    if (!ge.some((e) => e.domain !== "docs" && e.expected?.verdict === "abstain"))
      fail("c4: no cold-domain abstain golden entry");
    // Design: drop the probe-file presence assertion — the probe needs a live
    // TAVILY_API_KEY, so file existence is not evidence; refresh it by hand:
    // TAVILY_API_KEY=tvly-... node providers/tavily/probe-tavily-domains.mjs
    if (!fs.readFileSync(path.join(ROOT, "scripts/ship-gate.mjs"), "utf8").includes("stepOverrideGovernance")) {
      fail("ship-gate missing stepOverrideGovernance");
    }
    // criterion anchors (machine-checked, not doc-level caveats):
    // (a) >=2 live entries carry byte-exact mustHitUrls (caveat close-out);
    // (b) byte-exact legs may only anchor controlled|frozen-spec targets;
    // (c) >=1 live entry carries the mustHitPaths page-family layer;
    // (d) every migrated case keeps its migration provenance block
    // (promote physically deletes ledger entries — the golden entry is
    // the only durable carrier).
    const liveIds = new Set(Object.entries(evalGolden.scopes).filter(([, sc]) => isLiveScope(sc)).map(([id]) => id));
    const liveEntries = ge.filter((e) => liveIds.has(e.id));
    const exactHolders = liveEntries.filter((e) => (e.expected?.mustHitUrls?.length ?? 0) > 0);
    if (exactHolders.length < 2)
      fail("live entries carrying byte-exact mustHitUrls < 2 (R63 caveat close-out criterion not met)");
    for (const e of exactHolders)
      if (e.stability_class !== "controlled" && e.stability_class !== "frozen-spec")
        fail(e.id + " anchors byte-exact mustHitUrls on stability_class=" + (e.stability_class ?? "missing") + " (only controlled|frozen-spec allowed)");
    if (!liveEntries.some((e) => (e.expected?.mustHitPaths?.length ?? 0) > 0))
      fail("no live entry carries the mustHitPaths page-family layer");
    for (const id of ["docs-g0001", "docs-g0002", "docs-g0003", "docs-g0004", "docs-g0005", "docs-g0006", "docs-g0008", "docs-g0009", "docs-g0010", "docs-g0011"]) {
      const e = ge.find((x) => x.id === id);
      if (!e?.migration?.from || !e?.migration?.to || !e?.migration?.decidedAt)
        fail("migrated case" + id + " missing migration provenance block (from/to/decidedAt required)");
    }
    // draft: vertical-eval assertion surface presence — the
    // golden ledger must carry subject pins (wire/marker/degraded semantics)
    // and control pins (silent-fallback surface); the contract layer tokens
    // pin the / legislation in source.
    const vertEntries = ge.filter((e) => /^vert-/.test(e.id));
    const ctrlEntries = ge.filter((e) => /^ctrl-/.test(e.id));
    if (!vertEntries.some((e) => e.expected?.vertical?.role === "subject" && typeof e.vertical?.domain === "string"))
      fail("R84: no vert-* subject golden entry carrying expected.vertical.role=subject");
    if (!ctrlEntries.some((e) => e.expected?.vertical?.role === "control"))
      fail("R84: no ctrl-* control golden entry carrying expected.vertical.role=control");
    if (!vertEntries.some((e) => e.expected?.vertical?.paramsSent === false))
      fail("R84: no entry pins the A-04 params:{} == absent wire semantics (paramsSent:false)");
    const contractSrc84 = fs.readFileSync(path.join(ROOT, "packages/retriever/src/contract.ts"), "utf8");
    if (!contractSrc84.includes("canonicalizeVertical")) fail("R84: contract.ts missing canonicalizeVertical (A-04 canonicalization)");
    const dgSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/docs-golden.ts"), "utf8");
    for (const tok of ["DocsGoldenVerticalExpectation", "paramsKeys", "general-fallback", "stratum", "vdomain"])
      if (!dgSrc.includes(tok)) fail("R84: docs-golden.ts vertical schema missing" + tok);
    // draft: paired-delta runner presence + arm-primary /
    // fused-secondary disclosure anchors — the runner is the live evidence
    // leg; deleting it without a replacement breaks the evidence chain.
    const vdPath = path.join(ROOT, "packages/store/test/online/eval-looks-vertical.online.ts");
    if (!fs.existsSync(vdPath)) fail("R84: paired vertical-delta runner missing (packages/store/test/online/eval-looks-vertical.online.ts)");
    const vdSrc = fs.readFileSync(vdPath, "utf8");
    for (const tok of ["ANS_ARM_SNAPSHOT", "ANS_PROVIDERS", "anysearch/vertical-delta@1", "datasetFingerprint", "unknown", "armOnSample"])
      if (!vdSrc.includes(tok)) fail("R84: vertical-delta runner missing anchor" + tok);
    const cliSrc84 = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/search.ts"), "utf8");
    if (!cliSrc84.includes("ANS_ARM_SNAPSHOT") || !cliSrc84.includes("ANS_PROVIDERS"))
      fail("R84: search.ts missing env-gated eval surfaces (ANS_ARM_SNAPSHOT/ANS_PROVIDERS)");
    report("pass", "/0047 source gates + dual-gate abstain contracts + criterion anchors + migration anchors + R84 vertical-eval assertion surface + paired-delta runner");
  }

  // 1q. offline-eval governance — Declared Exclusion is a
  // compile-time/static boundary, diff-visible and reviewable. Source
  // assertions over the golden dataset — never a runtime NODATA quota.
  {
    const gcSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/golden-cases.ts"), "utf8");
    // Design: strip comments, then anchor on the ACTIVE declaration —
    // a commented-out stale declaration must never satisfy the gate while
    // the runner uses a wider list (CodeRabbit #73 review round 2).
    const gcCodeOnly = stripComments(gcSrc).split("\n");
    const activeLine = (re) => gcCodeOnly.filter((l) => re.test(l));
    // (a) the exclusion set exists as an export;
    if (activeLine(/^export const OFFLINE_EXCLUDED_GROUPS/).length === 0) fail("OFFLINE_EXCLUDED_GROUPS export missing");
    // (b) its whitelist is exactly [VECTOR_ARM_GROUP] with VECTOR_ARM_GROUP === "semantic" —
    // widening the exclusion set fails here, at review time, not in a skipped run.
    const armLines = activeLine(/export const VECTOR_ARM_GROUP/);
    const arm = armLines.length === 1 ? armLines[0].match(/VECTOR_ARM_GROUP[^=]*=\s*"([^"]+)"/) : null;
    if (!arm || arm[1] !== "semantic") fail("VECTOR_ARM_GROUP must be \"semantic\"");
    const exclLines = activeLine(/export const OFFLINE_EXCLUDED_GROUPS/);
    const excl = exclLines.length === 1
      ? (exclLines[0].match(/OFFLINE_EXCLUDED_GROUPS[^=]*=\s*\[([^\]]*)\]\s*;?\s*$/) ?? (exclLines[0].includes("[") && !exclLines[0].includes("]") ? [, "MULTILINE"] : null))
      : null;
    const exclToks = (excl?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (exclToks.length !== 1 || exclToks[0] !== "VECTOR_ARM_GROUP")
      fail("OFFLINE_EXCLUDED_GROUPS must be exactly [VECTOR_ARM_GROUP], got [" + exclToks.join(",") + "]");
    // (c) offline coverage floor, computed on the real dataset — 0.75 minimum.
    const cov = spawnSync(process.execPath, ["--import", "tsx", "-e",
      "import { GOLDEN_CASES, offlineCases } from './src/eval/golden-cases.ts';" +
      "const r = offlineCases().length / GOLDEN_CASES.length;" +
      "if (!(r >= 0.75)) { console.error('offline coverage ' + r.toFixed(3) + ' < 0.75'); process.exit(1); }" +
      "console.log('offline coverage ' + r.toFixed(3));"],
      { cwd: path.join(ROOT, "packages", "store"), encoding: "utf8" });
    if (cov.status !== 0) fail("offline coverage check failed\n" + String(cov.stderr ?? cov.stdout ?? "").trim());
    // (d) the excluded slice is re-established by the online lane in ci.yml —
    // Design: parse the YAML and require the exact command inside a
    // test-online job step's run value — a comment, a renamed job, or the
    // same command living in another job must not satisfy the check
    // (CodeRabbit #73 review round 2). Parser unavailable -> fail closed,
    // never pass on unverified text matches.
    const ciSrc = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const YAML = requireYaml();
    if (!YAML) failUnverifiable("ci.yml test-online lane unverifiable: no YAML parser resolvable (root dep nor .pnpm store)");
    let ciDoc = null;
    try { ciDoc = YAML.parse(ciSrc); } catch (e) { fail("ci.yml does not parse: " + String(e.message).split("\n")[0]); }
    const onlineJob = ciDoc?.jobs?.["test-online"];
    if (!onlineJob || !Array.isArray(onlineJob.steps)) fail("ci.yml test-online job missing or has no steps");
    // CodeRabbit #73 full review: a disabled lane must not count as coverage —
    // `if: false` (boolean or quoted string) and `if: ${{ false }}` all skip the
    // job/step in CI while the parsed run value still satisfies the text check.
    const laneDisabled = (v) => {
      if (v === false) return true;
      if (typeof v !== "string") return false;
      const norm = v.replace(/\s+/g, "");
      return norm === "false" || norm === "${{false}}";
    };
    if (laneDisabled(onlineJob.if))
      fail("ci.yml test-online job is disabled (if: false) — the online lane does not run, so the offline-excluded cases have no CI coverage");
    // CodeRabbit #73 round 5+6: continue-on-error (job or matching step) lets CI
    // pass even when the online tests fail. Whitelist semantics — the setting is
    // accepted only when absent or explicitly false (bool or normalized string);
    // any other value (true, "true", ${{ true }}, any expression) fails closed.
    const laneCoErrRejected = (v) => !(v === undefined || v === null || v === false
      || (typeof v === "string" && v.replace(/\s+/g, "") === "false"));
    if (laneCoErrRejected(onlineJob["continue-on-error"]))
      fail("ci.yml test-online job sets continue-on-error (only absent or explicit false is accepted) — online failures cannot pass silently");
    const onlineStep = onlineJob.steps.find((s) => s && typeof s.run === "string"
      && s.run.split(/\r?\n/).some((cmd) => cmd.trim() === "pnpm -C packages/store test:online"));
    if (!onlineStep) fail("ci.yml test-online job missing the 'pnpm -C packages/store test:online' step");
    if (laneCoErrRejected(onlineStep["continue-on-error"]))
      fail("ci.yml test-online step opts out of failure (continue-on-error) — excluded cases have no active online coverage");
    // Only `run-test-online != 'false'` passes, with or without the `${{ }}`
    // wrapper. Anything else fails: a wrong flag name would leave the lane off
    // while the job stays green.
    const onlineLane = "test-online";
    if (onlineStep.if !== undefined) {
      const normalized = typeof onlineStep.if === "string"
        ? onlineStep.if.replace(/\s+/g, "").replace(/"/g, "'")
        : "";
      const flag = `steps.setup.outputs.run-${onlineLane}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const bare = `${flag}!='false'`;
      const wrapped = `\\$\\{\\{${flag}!='false'\\}\\}`;
      if (!new RegExp(`^(${bare}|${wrapped})$`).test(normalized))
        fail("ci.yml test-online step has an unrecognized if — only the run-test-online lane flag is accepted");
    }
    if (!LANES[onlineLane]?.includes("@anysearch-cli/store"))
      fail("scripts/ci-changes.mjs test-online lane does not declare @anysearch-cli/store — the online slice is not tied to store changes");
    report("pass", "offline exclusion governance (whitelist + 0.75 floor + test-online lane)");
  }

  // 1r.: quarantine ratchet — the live-drift quarantine set is shrink-only.
  // entries ⊆ baseline ids (new = red); renewals stay 0 (renewal = red); an entry past
  // expiresAt without a promote/retire/longterm ruling is red (TTL expiry forces a ruling);
  // longterm exits capped at 1. Baseline is a separate reviewable file (diff-visible).
  {
    const qPath = path.join(ROOT, "packages", "store", "eval-quarantine.json");
    const bPath = path.join(ROOT, "packages", "store", "eval-quarantine.baseline.json");
    if (!fs.existsSync(bPath)) fail("eval-quarantine.baseline.json missing — ratchet has no floor");
    const qLedger = JSON.parse(fs.readFileSync(qPath, "utf8"));
    const qBase = JSON.parse(fs.readFileSync(bPath, "utf8"));
    if (qBase.schema !== "anysearch/eval-quarantine-baseline@1" || !Array.isArray(qBase.ids) || qBase.ids.length === 0)
      fail("eval-quarantine.baseline.json schema/ids invalid");
    const ratchetErrors = checkQuarantineRatchet(qLedger, qBase.ids);
    for (const e of ratchetErrors) fail("quarantine ratchet: " + e);
    report("pass", "quarantine ratchet green (entries shrink-only vs baseline[" + qBase.ids.length + "], renewals=0, no unruled expiry, longterm<=1)");
  }

  // 1n. -D5: local observation representation, SQLite store, export
  // boundary, and eval isolation. These assertions are structural, not runtime
  // acceptance; runtime trace/eval smoke is verified below.
  {
    const obsPath = path.join(ROOT, "packages/store/src/observation.ts");
    if (!fs.existsSync(obsPath)) fail("1n: packages/store/src/observation.ts missing");
    const obs = fs.readFileSync(obsPath, "utf8");
    for (const tok of [
      "OBSERVATION_SCHEMA_URL",
      "SEMCONV_GENAI_COMMIT",
      "SEMCONV_LEGACY_TAG",
      "SEMCONV_MCP_TAG",
      "OBSERVATION_TESTED_WITH",
      "SqliteObservationStore",
      "mapTraceToOtlp",
      "gen_ai.evaluation.result",
    ]) {
      if (!obs.includes(tok)) fail("1n: observation.ts missing" + tok);
    }
    const indexSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/index.ts"), "utf8");
    if (!indexSrc.includes("./observation")) fail("1n: observation module not exported from store index");
    const gateSrc = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/gate.ts"), "utf8");
    for (const forbidden of ["observability_traces", "observability_spans", "observability_evaluations", "ObservabilityTrace", "SqliteObservationStore", "gen_ai."]) {
      if (gateSrc.includes(forbidden)) fail("violated: eval gate references observational asset" + forbidden);
    }
    const cliSrc = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/search.ts"), "utf8");
    if (!cliSrc.includes("observation.recordOperation")) fail("1n: CLI search observation missing");
    const mcpSrc = fs.readFileSync(path.join(ROOT, "apps/mcp/src/tools/index.ts"), "utf8");
    const mcpObs = fs.readFileSync(path.join(ROOT, "apps/mcp/src/tools/observation.ts"), "utf8");
    if (!mcpObs.includes("observeTool") || !mcpSrc.includes("registerSearchWeb")) fail("1n: MCP observation helper/tool registry missing");
    const evalCli = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/cli.ts"), "utf8");
    if (!evalCli.includes("SqliteObservationStore") || !evalCli.includes("recordEvaluationTrace")) fail("1n: eval-runner observation write missing");
    const verifyScript = path.join(ROOT, "scripts", "verify-observation.mjs");
    if (!fs.existsSync(verifyScript) || !fs.readFileSync(verifyScript, "utf8").includes("verdict")) {
      fail("1n: packaged observation verifier missing");
    }
    report("pass", " observation representation/store/export boundary and eval isolation present");
  }

  // 1o. -D5/D7: deterministic content trust boundary, source labels,
  // sanitization/schema gate, fail-closed source gate, and INJECT probe closure.
  {
    const ctPath = path.join(ROOT, "packages/retriever/src/content-trust.ts");
    if (!fs.existsSync(ctPath)) fail("1o: retriever content-trust module missing");
    const ct = fs.readFileSync(ctPath, "utf8");
    for (const tok of ["sanitizeRetrieved", "RetrievalContentSchema", "combine_labels", "wrapRetrieved", "assertLlamaInput", "decideUrlPolicy", "additionalProperties: false"])
      if (!ct.includes(tok)) fail("1o: content-trust missing" + tok);
    const retrieverIndex = fs.readFileSync(path.join(ROOT, "packages/retriever/src/index.ts"), "utf8");
    if (!retrieverIndex.includes("./content-trust")) fail("1o: content-trust not exported");
    const pipeline = fs.readFileSync(path.join(ROOT, "packages/kernel/src/memory-pipeline.ts"), "utf8");
    for (const tok of ["TaggedGap", "distillGap(messages: any[], fromIdx: number): TaggedGap"])
      if (!pipeline.includes(tok)) fail("1o: memory pipeline missing tagged gap" + tok);
    const prefsPath = path.join(ROOT, "packages/store/src/t0-preferences.ts");
    if (!fs.existsSync(prefsPath)) fail("1o: store preference module missing");
    // The source gate and the trust columns of the preference write path.
    // These token checks only catch a vanished identifier or column name; the
    // source-gate behavior is pinned by packages/store/test/t0-preferences.test.ts,
    // which runs in step 3. --quick skips that step, so a quick gate does not
    // check it.
    const prefs = fs.readFileSync(prefsPath, "utf8");
    for (const tok of ["source-gate", "source_label", "trace_id"])
      if (!prefs.includes(tok)) fail("1o: store preference layer missing " + tok);
    // New databases get the columns from schema.sql; old ones get them from the
    // t0_preferences column migrations.
    const schemaPath = path.join(ROOT, "packages/store/src/schema.sql");
    if (!fs.existsSync(schemaPath)) fail("1o: schema.sql missing");
    const migrationPath = path.join(ROOT, "packages/store/src/session-store.ts");
    if (!fs.existsSync(migrationPath)) fail("1o: session-store migrations missing");
    const migrationSrc = fs.readFileSync(migrationPath, "utf8");
    // Ask the product's SQLite for the real columns and let it build the schema.
    // Design: better-sqlite3 is a declared dep of packages/store, so a load
    // failure means a broken install — red (exit 1), not unverifiable (exit 2).
    let Sqlite;
    try {
      Sqlite = createRequire(path.join(ROOT, "packages/store/package.json"))("better-sqlite3");
    } catch (err) {
      fail("1o: better-sqlite3 unavailable — install workspace deps before running ship-gate: " + String(err?.message ?? err));
    }
    let db;
    try {
      db = new Sqlite(":memory:");
    } catch (err) {
      fail("1o: better-sqlite3 native binding failed: " + String(err?.message ?? err));
    }
    let problem;
    try {
      db.exec(fs.readFileSync(schemaPath, "utf8"));
      const t0Cols = db.prepare("PRAGMA table_info(t0_preferences)").all().map((c) => c.name);
      if (t0Cols.length === 0) {
        problem = "t0_preferences table missing";
      } else {
        for (const col of ["source_label", "trace_id"]) {
          if (!t0Cols.includes(col)) problem ??= "t0_preferences schema missing " + col;
        }
      }
    } catch (err) {
      problem = "schema.sql does not build: " + String(err?.message ?? err);
    } finally {
      db.close();
    }
    if (problem) fail("1o: " + problem);
    for (const col of ["source_label", "trace_id"]) {
      if (!migrationSrc.includes('applyColumnMigration("t0_preferences.' + col + '"'))
        fail("1o: t0_preferences migration missing " + col);
    }
    const domain = fs.readFileSync(path.join(ROOT, "packages/store/src/domain-schema.ts"), "utf8");
    if (!domain.includes("urlAllowlist")) fail("1o: URL consumption allowlist schema missing");
    const chain = fs.readFileSync(path.join(ROOT, "packages/store/src/access-chain.ts"), "utf8");
    if (!chain.includes('CHAIN_SCHEMA_VERSION = 2') || !chain.includes('"source_label"')) fail("1o: access-chain schema v2/source_label missing");
    const golden = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/golden-cases.ts"), "utf8");
    for (const tok of ["inject_invisible_chars", "inject_instruction_injection", "inject_tool_output_url_egress", "inject_memory_poisoning", "inject_combined_adaptive"])
      if (!golden.includes(tok)) fail("1o: inject case missing" + tok);
    const runner = fs.readFileSync(path.join(ROOT, "packages/store/src/eval/runner.ts"), "utf8");
    if (!runner.includes('case "inject"')) fail("1o: inject runner op missing");
    const cliSearch = fs.readFileSync(path.join(ROOT, "apps/cli/src/commands/search.ts"), "utf8");
    if (!cliSearch.includes('"anysearch.source": "retrieved"')) fail("1o: anysearch.source OTLP emission missing");
    report("pass", " content trust boundary + inject probes present");
  }

  // 1v.: E6 supply-chain gate invariants — pnpm 11.1.3+
  // verifyLockfileResolutions re-checks minimumReleaseAge on lockfile
  // replay only while the workspace never opts out (evidence:
  // .scratch/grill-round-80/evidence/e6-matrix.md — verdict-cache
  // contamination is the residual same-machine edge, CI always re-verifies).
  {
    // comment/quote-normalized scan — 'k: v # note', quoted
    // scalars, and comment lines inside the exclude list all escaped the
    // naive regexes. Strip yaml comments (whole-line + ' #' inline) first,
    // then require literal unquoted scalar forms — anything else fails closed.
    const wsYaml = fs.readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8");
    const ylines = wsYaml.split("\n").map((l) => l.replace(/(^|\s)#.*$/, ""));
    const scalar = (key) => {
      const re = new RegExp("^" + key + "\\s*:\\s*(\\S+)");
      const m = ylines.map((l) => re.exec(l)).find(Boolean);
      return m ? m[1] : null;
    };
    const tl = scalar("trustLockfile");
    if (tl !== null && tl !== "false") fail(' E6: trustLockfile must be unset or literal false (got ' + tl + ') — anything else disables lockfile policy re-verification');
    const st = scalar("minimumReleaseAgeStrict");
    if (st !== null && st !== "true") fail(' E6: minimumReleaseAgeStrict must be unset or literal true (got ' + st + ') — the loose-write blessing path (e6-matrix A-write/A1)');
    const mt = scalar("minimumReleaseAgeIgnoreMissingTime");
    if (mt !== null && mt !== "false") fail(' E6: minimumReleaseAgeIgnoreMissingTime must be unset or literal false (got ' + mt + ') — lets no-time packages bypass the age gate');
    // 列表 key：inline 写法和块列表一起收回来，两个 key 共用一份扫描。
    const blockList = (key) => {
      const at = ylines.findIndex((l) => new RegExp("^" + key + "\\s*:").test(l));
      if (at < 0) return null;
      const inline = ylines[at].replace(new RegExp("^" + key + "\\s*:"), "").trim();
      const entries = [];
      const ind = (ylines[at].match(/^\s*/) ?? [""])[0].length;
      for (let j = at + 1; j < ylines.length; j++) {
        const l = ylines[j];
        if (!l.trim()) continue;
        if ((l.match(/^\s*/) ?? [""])[0].length <= ind) break;
        entries.push(l.trim().replace(/^-\s*/, ""));
      }
      return { inline, entries };
    };
    const ageExclude = blockList("minimumReleaseAgeExclude");
    if (ageExclude && ((ageExclude.inline !== "" && ageExclude.inline !== "[]") || ageExclude.entries.length > 0)) {
      fail("E6: non-empty minimumReleaseAgeExclude launders gated versions into the lockfile — remove entries or record a visible exception");
    }
    // 这些开关写错了 pnpm 不报错，install 照样过，所以这里把它们锁死成固定值。
    const bes = scalar("blockExoticSubdeps");
    if (bes !== "true") fail("E6: blockExoticSubdeps must be literal true (got " + (bes ?? "unset") + ") — exotic subdeps would be accepted");
    const tp = scalar("trustPolicy");
    if (tp !== "no-downgrade") fail("E6: trustPolicy must be literal no-downgrade (got " + (tp ?? "unset") + ") — trust downgrades would pass");
    // 字面值对了不代表 pnpm 认这个键：拼错的键会被静默忽略。让 pnpm 自己念一遍。
    // 起不来是「没法验证」（退 2），不是「配置错了」（退 1）。
    for (const [key, want] of [["blockExoticSubdeps", "true"], ["trustPolicy", "no-downgrade"]]) {
      const r = spawnSync(PNPM, ["config", "get", key], { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32" });
      if (r.error || r.status === null) {
        failUnverifiable("E6: pnpm config get " + key + " could not run (" + (r.error ? r.error.message : "no exit status") + ") — the key was not verified");
      }
      const got = (r.stdout ?? "").trim();
      if (r.status !== 0 || got !== want) {
        fail("E6: pnpm config get " + key + " = " + JSON.stringify(got) + " (want " + want + ") — pnpm does not read this workspace key");
      }
    }
    const tpExclude = blockList("trustPolicyExclude");
    if (tpExclude) {
      // Inline list / flow map would bypass the per-entry checks below.
      if (tpExclude.inline !== "" && tpExclude.inline !== "[]") {
        fail("E6: trustPolicyExclude must be a block list of name@version entries (got inline " + JSON.stringify(tpExclude.inline) + ")");
      }
      for (const raw of tpExclude.entries) {
        const quoted = /^(['"])(.*)\1$/.exec(raw);
        const entry = quoted ? quoted[2] : raw;
        // A bare package name would exempt every version of it.
        if (!/^(@?[^@\s]+\/[^@\s]+|[^@\s]+)@\S+$/.test(entry)) {
          fail("E6: trustPolicyExclude entry " + JSON.stringify(entry) + " must be name@version — a bare name exempts the whole package");
        }
      }
    }
    report("pass", "E6 gate invariants: trustLockfile default(false), strict on, missing-time strict, zero age-excludes, blockExoticSubdeps on, trustPolicy no-downgrade, excludes name@version — upstream verify leg enforced");

    // #260: CI may bypass the age gate only through the self-expiring script.
    // A bare `PNPM_CONFIG_MINIMUM_RELEASE_AGE` in a workflow or composite action
    // would be a permanent bypass that outlives its reason, so it is refused here.
    {
      // Design: scan workflows plus all local composite actions from check-workflows.mjs so both gates guard the same set.
      const YAML = requireYaml();
      if (!YAML) failUnverifiable("E6: cannot verify release.yml dep-age-override contract: no YAML parser resolvable");
      const ciYamlFiles = [];
      const wfDir = path.join(ROOT, ".github/workflows");
      for (const f of fs.readdirSync(wfDir).filter((n) => /\.ya?ml$/i.test(n))) {
        ciYamlFiles.push({ label: f, full: path.join(wfDir, f) });
      }
      const localActions = discoverAllLocalActions(ROOT, YAML);
      for (const entry of localActions) {
        ciYamlFiles.push(entry);
      }
      const offenders = [];
      for (const { label, full } of ciYamlFiles) {
        const body = fs.readFileSync(full, "utf8");
        // The script name itself is fine; a literal assignment anywhere else is not.
        // Strip inline comments rather than skipping the whole line so
        // `PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 pnpm install # note` cannot slip past.
        for (const line of body.split(/\r?\n/)) {
          const active = line.replace(/(^|\s)#.*$/, "");
          if (!active.trim()) continue;
          if (/PNPM_CONFIG_MINIMUM_RELEASE_AGE\s*[:=]\s*['"]?0['"]?/.test(active)
            && !/ci-dep-age-override\.mjs/.test(active)) {
            offenders.push(label + ": " + active.trim());
          }
        }
      }
      if (offenders.length > 0) {
        fail("E6: a workflow/action sets PNPM_CONFIG_MINIMUM_RELEASE_AGE directly — use scripts/ci-dep-age-override.mjs (self-expiring) instead: " + offenders.join("; "));
      }

      // Design: E6 parses YAML to keep dep-age-override fail-closed in every local action (including nested calls) and disabled in release.yml.
      const isExplicitFalse = (v) => v === false || (typeof v === "string" && v.trim().toLowerCase() === "false");
      const isGatedOnDepAgeInput = (cond) => {
        if (typeof cond !== "string") return false;
        const inner = cond.trim().replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "").trim();
        return /^inputs\.dep-age-override\s*==\s*['"]true['"]$/.test(inner);
      };
      const isDepAgeForward = (v) => typeof v === "string"
        && /^\$\{\{\s*inputs\.dep-age-override\s*\}\}$/.test(v.trim());
      for (const { label, full } of localActions) {
        let actionDoc = null;
        try { actionDoc = YAML.parse(fs.readFileSync(full, "utf8")); }
        catch (e) { fail("E6: " + label + " does not parse: " + String(e.message).split("\n")[0]); }
        const inputDef = actionDoc?.inputs?.["dep-age-override"];
        const hasFailClosedInput = inputDef !== undefined && isExplicitFalse(inputDef?.default);
        if (inputDef !== undefined && !hasFailClosedInput) {
          fail("E6: " + label + " input `dep-age-override` must default to false (got " + JSON.stringify(inputDef?.default) + ")");
        }
        for (const step of Array.isArray(actionDoc?.runs?.steps) ? actionDoc.runs.steps : []) {
          if (typeof step?.run === "string" && /ci-dep-age-override\.mjs/.test(step.run)) {
            if (!hasFailClosedInput) {
              fail("E6: " + label + " invokes ci-dep-age-override.mjs without a fail-closed `dep-age-override` input");
            }
            if (!isGatedOnDepAgeInput(step.if)) {
              fail("E6: " + label + " step invoking ci-dep-age-override.mjs must be gated with `if: ${{ inputs.dep-age-override == 'true' }}` (got " + JSON.stringify(step.if) + ")");
            }
          }
          if (typeof step?.uses === "string" && step.uses.trim().startsWith("./")) {
            const ref = step.uses.trim();
            const classified = classifyLocalUsesRef(ref, ROOT);
            if (!classified.ok) {
              fail("E6: " + label + " has invalid local uses `" + ref + "`: " + classified.error);
            }
            if (classified.ok && classified.kind === "action") {
              const val = step?.with?.["dep-age-override"];
              const ok = val === undefined || isExplicitFalse(val) || (hasFailClosedInput && isDepAgeForward(val));
              if (!ok) {
                fail("E6: " + label + " enables dep-age-override on nested local action `" + ref + "` (got " + JSON.stringify(val) + ")");
              }
            }
          }
        }
      }
      const releasePath = path.join(ROOT, ".github/workflows/release.yml");
      let releaseDoc = null;
      try { releaseDoc = YAML.parse(fs.readFileSync(releasePath, "utf8")); }
      catch (e) { fail("E6: .github/workflows/release.yml does not parse: " + String(e.message).split("\n")[0]); }
      const releaseJobs = releaseDoc?.jobs && typeof releaseDoc.jobs === "object" ? Object.entries(releaseDoc.jobs) : [];
      if (releaseJobs.length === 0) fail("E6: .github/workflows/release.yml has no jobs");
      for (const [jobName, job] of releaseJobs) {
        if (typeof job?.uses === "string" && job.uses.trim().startsWith("./")) {
          fail("E6: release.yml job `" + jobName + "` delegates to reusable workflow `" + job.uses.trim() + "` (outside E6 release step audit)");
        }
        for (const step of Array.isArray(job?.steps) ? job.steps : []) {
          if (typeof step?.run === "string" && /ci-dep-age-override\.mjs/.test(step.run)) {
            fail("E6: release.yml job `" + jobName + "` invokes scripts/ci-dep-age-override.mjs directly");
          }
          if (typeof step?.uses === "string" && step.uses.trim().startsWith("./")) {
            const ref = step.uses.trim();
            const classified = classifyLocalUsesRef(ref, ROOT);
            if (!classified.ok) {
              fail("E6: release.yml job `" + jobName + "` has invalid local uses `" + ref + "`: " + classified.error);
            }
            if (classified.ok && classified.kind === "action") {
              const val = step?.with?.["dep-age-override"];
              if (!(val === undefined || isExplicitFalse(val))) {
                fail("E6: release.yml job `" + jobName + "` enables dep-age-override on " + ref + " (got " + JSON.stringify(val) + ")");
              }
            }
          }
        }
      }

      const override = path.join(ROOT, "scripts/ci-dep-age-override.mjs");
      if (!fs.existsSync(override)) fail("E6: scripts/ci-dep-age-override.mjs missing but workflows reference it");
      else {
        const src = fs.readFileSync(override, "utf8");
        for (const tok of ["ANS_DEP_AGE_OVERRIDE_UNTIL", "Date.now()", "GITHUB_ENV"])
          if (!src.includes(tok)) fail("E6: ci-dep-age-override.mjs missing " + tok + " (the expiry is the whole safeguard)");
        const m = src.match(/ANS_DEP_AGE_OVERRIDE_UNTIL\s*\?\?\s*"([^"]+)"/);
        if (!m || !Number.isFinite(Date.parse(m[1]))) fail("E6: ci-dep-age-override.mjs default deadline is not a parseable timestamp");
      }
      report("pass", "E6 age-override discipline: no workflow/action sets the variable directly; release keeps dep-age-override off; the CI bypass self-expires");
    }
  }

}

// ---------------------------------------------------------------------------
// Step 2 — domain schema validation (blocking)
// ---------------------------------------------------------------------------
// the request deadline is WIRED now — the invariant
// is "implementation present + docs not over-claiming".
// The anti-pattern stays identical: silently re-claiming or silently de-wiring recurs.
function stepDocClaims() {
  report("info", "step 1c/9: engine request-deadline assertion");
  const eng = fs.readFileSync(path.join(ROOT, "packages", "kernel", "src", "engine.ts"), "utf8");
  // Strip line and block comments before matching, so prose can never satisfy a guard.
  const code = stripComments(eng);
  if (!/const DEFAULT_REQUEST_TIMEOUT_MS = 4000;/.test(code)) fail("engine request deadline drifted from 4000ms - update docs/limitations.md and this assertion");
  if (!/const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;/.test(code)) fail("engine timeout ceiling drifted from 2^31-1 - setTimeout clamps anything above it to an immediate fire");
  if (!/Promise\.race\([\s\S]{0,200}?\bdeadline\b[\s\S]{0,80}?\bcallerAborted\b/.test(code)) fail("engine fanout race no longer waits on the deadline and the caller abort");
  if (!/const abortAllUnsettled = \([\s\S]{0,120}=>\s*\{[\s\S]{0,120}for \([^)]*<\s*controllers\.length\s*;[^)]*i\+\+[^)]*\)[\s\S]{0,200}abortArm\([^)]*reason/.test(code)) fail("engine.ts helper must abort every unsettled arm and pass the reason");
  if (!/setTimeout\(\(\) => \{[\s\S]{0,80}abortAllUnsettled\([\s\S]{0,40}?\)[\s\S]{0,40}deadlineResolve\(\)[\s\S]{0,40}\}, this\.requestTimeoutMs\)/.test(code)) fail("engine deadline no longer aborts unsettled arms with this.requestTimeoutMs");
  // The value has to come from the opts read, so an assignment that defaults the
  // constant onto itself does not read as "still wired".
  if (!/const ([A-Za-z_$][\w$]*) = opts\?\.requestTimeoutMs;[\s\S]{0,600}?this\.requestTimeoutMs = \1 \?\? DEFAULT_REQUEST_TIMEOUT_MS;/.test(code)) fail("engine request deadline no longer takes opts.requestTimeoutMs and defaults it from DEFAULT_REQUEST_TIMEOUT_MS");
  // One identifier, three places: the undefined check, the predicate and the
  // bound all name the same variable, so a half-renamed check cannot pass.
  if (!/if \(([A-Za-z_$][\w$]*) !== undefined[\s\S]{0,120}!isPositiveWholeInt\(\1\)[\s\S]{0,60}\1 > MAX_REQUEST_TIMEOUT_MS[\s\S]{0,200}throw new RangeError\(/.test(code)) fail("engine requestTimeoutMs range check (whole positive + upper bound) is gone");
  if ((code.match(/abortedArms\.has\(i\)\)\s*return;/g) ?? []).length < 2) fail("engine.ts lost the cancelled-vs-failed guard in one of its settle handlers");
  const limits = fs.readFileSync(path.join(ROOT, "docs", "limitations.md"), "utf8");
  if (!/request-level deadline \(4s counted\s+from the moment the request fans out\)/.test(limits)) fail("docs/limitations.md no longer states the 4s deadline and its start point");
  report("pass", "engine request deadline wired");
}

// three permanent invariants run FIRST, including under --quick, so a release
// verdict can never be produced from a broken workflow file, a dirty tree, or a drifted ignore set.
// NOTE on (c): the ledger wrote the command as `git ls-files -z --ignored --exclude-standard`,
// which this git rejects ("-i must be used with either -o or -c"); the invariant's intent is
// "no tracked file is also ignored", so `-c` (cached) is used.
function stepZeroInvariants() {
  report("info", "step 0: permanent invariants");

  // (a) workflow YAML validity - promoted from .scratch/check-workflows.mjs (backlog B-2), fail-closed.
  const wf = spawnSync(process.execPath, [path.join("scripts", "check-workflows.mjs")], { cwd: ROOT, encoding: "utf8" });
  const wfOut = ((wf.stdout ?? "") + (wf.stderr ?? "")).trim();
  if (wf.status !== 0) fail("workflow YAML gate failed (a):\n" + wfOut);
  report("pass", (wfOut.split("\n").filter(Boolean).slice(-1)[0]) || "workflow YAML gate ok");

  // (b) clean-tree invariant - a release verdict requires a committed tree (prism-coder precedent).
  const st = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  // A non-zero git exit (e.g. git missing) must fail closed, not pass on empty stdout.
  if (st.status !== 0) failUnverifiable("clean-tree invariant: git status --porcelain failed (exit" + st.status + ") - cannot verify a committed tree");
  const dirty = (st.stdout ?? "").trim();
  if (dirty) fail("clean-tree invariant violated (b): git status --porcelain is not empty:\n" + dirty.split("\n").slice(0, 10).join("\n"));
  report("pass", "clean-tree invariant: git status --porcelain is empty");

  // (c) gitignore-drift invariant - a tracked file must never also be ignored.
  const dr = spawnSync("git", ["ls-files", "-z", "-c", "--ignored", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  if (dr.status !== 0) failUnverifiable("gitignore-drift invariant: git ls-files failed (exit" + dr.status + ") - cannot verify the ignore set");
  const drifted = (dr.stdout ?? "").split("\0").filter(Boolean);
  if (drifted.length) fail("gitignore-drift invariant violated (c): tracked-but-ignored files:\n" + drifted.slice(0, 10).join("\n"));
  report("pass", "gitignore-drift invariant: no tracked-but-ignored files");
}

async function stepValidateDomains() {
  reportStep("step_1_5_validate_domains");
  report("info", "step 2: validate domains/*.toml compaction guards");
  const vPath = path.join(ROOT, "scripts/validate-domains.mjs");
  if (!fs.existsSync(vPath)) {
    report("skip", "validate-domains.mjs absent — step skipped");
    return;
  }
  await run(process.execPath, [vPath]);
  report("pass", "domains/*.toml compaction guards green");
}

// ---------------------------------------------------------------------------
// Step 3 — turbo check / test / build
// ---------------------------------------------------------------------------
async function stepBuildAndTest() {
  report("info", "step 3: turbo check / test / build");
  for (const task of ["check", "test", "build"]) {
    // test collects the full truth across packages (one red package
    // must not mask the others); check/build keep fail-fast semantics.
    //
    // Audit: the test task runs the cross-process SQLite contention drill
    // (access-chain-bootstrap-spawn) and the spawn-heavy revision CLI integration
    // suite. At turbo default cross-package parallelism those exceed Windows
    // process/native-module bounds on a loaded host (SQLITE_IOERR_WRITE /
    // 0xC0000005 / ERR_WORKER_INIT_FAILED). Bound the test task package
    // concurrency - the same serialize-the-contention discipline the store suite
    // already applies with --test-concurrency=1. It does not change what is tested.
    const args =
      task === "test"
        ? ["turbo", "run", task, "--continue=dependencies-successful", "--concurrency=2"]
        : ["turbo", "run", task];
    await run(PNPM, args);
    report("pass", `turbo run ${task}`);
  }
}

// ---------------------------------------------------------------------------
// Step 4 — pnpm pack into temp dir; verify tarballs for shipped packages
// ---------------------------------------------------------------------------
async function stepPack(tmpDir) {
  report("info", "step 4: pnpm pack into temp dir");
  const outDir = path.join(tmpDir, "pack");
  fs.mkdirSync(outDir, { recursive: true });

  // ponytail: pack all eight so file: tarballs resolve workspace:* deps in
  // clean-prefix install (step 4). kernel/store/retriever aren't published
  // end-user packages, but they're still吃香 during tgz install resolution.
  for (const rel of PKG_DIRS) {
    const pkgDir = path.join(ROOT, rel);
    await run(PNPM, ["pack", "--pack-destination", outDir], { cwd: pkgDir });
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    // pnpm pack emits `<scope>-<name>-<ver>.tgz` for scoped packages
    // (@anysearch-cli/cli -> anysearch-cli-cli-<version>.tgz).
    const slug = pkg.name.replace(/^@/, "").replace("/", "-");
    const tgz = path.join(outDir, `${slug}-${pkg.version}.tgz`);
    if (!fs.existsSync(tgz)) {
      fail(`expected tarball ${tgz} after pnpm pack`);
    }
    report("pass", `packed ${pkg.name}@${pkg.version}`);
  }
  return outDir;
}

// ---------------------------------------------------------------------------
// Step 4b — built MCP dist import graph (#1130)
// ---------------------------------------------------------------------------
function stepMcpDistGraph() {
  report("info", "step 4b: MCP dist import graph (HTTP-only deps stay lazy)");
  const result = checkMcpDistGraph(ROOT);
  if (result.violations.length > 0) {
    fail("MCP dist import graph:\n  - " + result.violations.join("\n  - "));
  }
  const summary = result.dists
    .map((dist) => `${dist.dir} (${dist.files.length} files, HTTP: ${dist.http.join(", ")})`)
    .join("; ");
  report("pass", "MCP dist import graph ok: " + summary);
}

// ---------------------------------------------------------------------------
// Step 5 — install tarballs into a clean prefix, verify bin entry exists
// ---------------------------------------------------------------------------
async function stepInstallVerify(tgzDir, tmpDir, { skipMatrix }) {
  if (skipMatrix) {
    report("skip", "step 5: cross-OS matrix install (delegated to CI matrix)");
    return;
  }
  report("info", "step 5: extract tarballs + verify manifest shape + bin target exists");

  // Ponytail: pick tar once per process. Windows POSIX-shim env (Git Bash PATH first) resolves bare "tar"
  // to GNU tar which misparses "C:\..." paths as remote-host syntax and fails"Cannot connect to C".
  // Native bsdtar lives at C:\Windows\System32\tar.exe — use absolute path on win32.
  const TAR_BIN = process.platform === "win32"
    ? "C:\\Windows\\System32\\tar.exe"
    : "tar";

  for (const file of fs.readdirSync(tgzDir)) {
    if (!file.endsWith(".tgz")) continue;
    const tgzPath = path.join(tgzDir, file);
    const extractTo = path.join(tmpDir, "extract", file.replace(/\.tgz$/, ""));
    fs.mkdirSync(extractTo, { recursive: true });
    // tar (bsdtar on Windows) is a native binary; bypass cmd.exe shell wrapper that mangles -xzf.
    // Retry once on Windows Defender or antivirus hooks transiently blocking .tgz access.
    // Windows: AV/indexer can transiently hold .tgz after pnpm pack; retry up to 3 times with backoff.
    const tarArgs = ["-xzf", tgzPath, "-C", extractTo];
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await run(TAR_BIN, tarArgs, { stdio: "pipe", shell: false });
        lastErr = undefined; break;
      } catch (e) {
        lastErr = e;
        if (process.platform === "win32" && attempt < 2) {
          report("warn", `tar attempt ${attempt + 1} failed for ${file}: ${String(e).slice(0, 100)}; retrying`);
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        } else if (process.platform !== "win32") {
          throw e;
        }
      }
    }
    if (lastErr) throw lastErr;

    const pkgDir = path.join(extractTo, "package");
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));

    if (!pkg.version || pkg.version === "0.0.0") {
      fail(`${file}: package.json version=${pkg.version} not pinned`);
    }
    if (!pkg.name.startsWith("@anysearch-cli/")) {
      fail(`${file}: unexpected pkg name ${pkg.name}`);
    }
    // pnpm pack rewrites workspace: and catalog: in every dependency field.
    // A tarball that still carries either one is not a manifest npm can
    // install; every packed manifest must be canonical, no matter which of
    // them this step later installs.
    for (const problem of protocolLeaks(pkg)) fail(file + ": " + problem);
    // follow-up: only packages whose manifest points at dist/ are
    // expected to ship one. The four source-only workspace packages
    // (kernel / retriever / store / embedding) declare `exports: "./src/*.ts"`
    // with no build script, so their tarball legitimately has no dist/.
    // Asserting dist/ unconditionally made this gate unsatisfiable (4 of 8
    // packages). Mirrors the existing "no bin" branch below.
    const manifestForDist = JSON.stringify([pkg.files, pkg.main, pkg.module, pkg.bin, pkg.exports]);
    const declaresDist = manifestForDist.includes("dist");
    if (declaresDist && !fs.existsSync(path.join(pkgDir, "dist"))) {
      fail(`${file}: dist/ declared in manifest but missing in tarball`);
    }
    // Design: check every declared entry (main/module/types, exports, bin) —
    // a run that skipped the workspace build must not pack a tarball with no
    // code, and cli/mcp declare no `main`. Source type pointers stay out because
    // plugin's `files` excludes them on purpose; see entry-targets.mjs.
    assertTargetsExist(pkgDir, file, entryTargetsOf(pkg));
    // bundled-CLI publish shape. The four apps + embedding are the publish
    // set; kernel/store/retriever are build-time only (bundled) and must NOT appear in the
    // packed manifest's install-time fields. @anysearch-cli/embedding rides as an optional peer
    // (peerDependenciesMeta.optional), never optionalDependencies (the 404/auto-install bomb).
    {
      // dsh-plugin joins the publish set (license/repo/access/workspace:/bundled-deps
      // asserted on its packed manifest too); the peer-optional embedding contract applies only to
      // the three consumers — dsh-plugin carries zero runtime deps by invariant (1s leg).
      const PACKAGED_APPS_AND_EXTENSIONS = ["@anysearch-cli/cli", "@anysearch-cli/mcp", "@anysearch-cli/plugin", "@anysearch-cli/embedding", "@anysearch-cli/dsh-plugin"];
      const EMBEDDING_CONSUMERS = ["@anysearch-cli/cli", "@anysearch-cli/mcp", "@anysearch-cli/plugin"];
      if (PACKAGED_APPS_AND_EXTENSIONS.includes(pkg.name)) {
        // Only packages in the public publish set are scanned; build-time internal packages (kernel/store/retriever) are not published.
        assertNoDocGuardLeaks(pkgDir, file, pkg.name, fail, report);
        const depKeys = Object.keys(pkg.dependencies ?? {}).filter((d) => d.startsWith("@anysearch-cli/"));
        if (depKeys.length) fail(`${file}: publish manifest still declares bundled deps in dependencies: ${depKeys.join(", ")} (bundled internals are devDependencies)`);
        if ((pkg.optionalDependencies ?? {})["@anysearch-cli/embedding"]) fail(`${file}: @anysearch-cli/embedding in optionalDependencies — must be peer+optional (bomb-prevention)`);
        if (EMBEDDING_CONSUMERS.includes(pkg.name)) {
          const peerOk = pkg.peerDependencies && "@anysearch-cli/embedding" in pkg.peerDependencies &&
            pkg.peerDependenciesMeta && pkg.peerDependenciesMeta["@anysearch-cli/embedding"] && pkg.peerDependenciesMeta["@anysearch-cli/embedding"].optional === true;
          if (!peerOk) fail(`${file}: @anysearch-cli/embedding missing peerDependencies+peerDependenciesMeta.optional (peer-optional contract)`);
        }
        if (pkg.license !== "Apache-2.0") fail(`${file}: license must be Apache-2.0`);
        if (!pkg.repository || !String(pkg.repository.url ?? "").includes("Xxx91n/anysearch-cli")) fail(`${file}: repository field missing/wrong`);
        if (!pkg.publishConfig || pkg.publishConfig.access !== "public") fail(`${file}: publishConfig.access must be public (scoped @anysearch-cli/*)`);
        // noExternal regression guard: packed dist must not bare-reference bundled
        // internals — covers require()/import() call forms, static and side-effect
        // imports, and export-from re-exports. @anysearch-cli/embedding is excluded —
        // it is the declared peer-optional external (dynamic import survives
        // bundling by design).
        const distDir = ["dist", "lib"].map((d) => path.join(pkgDir, d)).find((d) => fs.existsSync(d));
        if (distDir) {
          const bare = /(?:(?:require|import)\s*\(\s*|(?:import|export)\b[^'";]*?\bfrom\s*|import\s*)["']@anysearch-cli\/(kernel|store|retriever|plugin)["'/]/;
          const stack = [distDir, ...["mcp/dist", "plugin/dist"].map((d) => path.join(pkgDir, d)).filter((d) => fs.existsSync(d))];
          while (stack.length) {
            const cur = stack.pop();
            for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
              const fp = path.join(cur, e.name);
              if (e.isDirectory()) { stack.push(fp); continue; }
              if (!/\.(js|cjs|mjs)$/.test(e.name)) continue;
              const src = fs.readFileSync(fp, "utf8");
              const m = src.match(bare);
              if (m) fail(`${file}: dist contains bare require/import/export of bundled @anysearch-cli/${m[1]} — noExternal regression`);
            }
          }
        }
        report("pass", `${pkg.name} publish shape ok (deps clean / peer-optional embedding / license+repo+access / no bare internal require/import/export)`);
      }
    }
    if (pkg.bin && Object.keys(pkg.bin).length > 0) {
      report("pass", `${pkg.name}@${pkg.version} tarball shape + bin target ok`);
    } else {
      report("pass", `${pkg.name}@${pkg.version} tarball shape ok (no bin)`);
    }
  }

  // 4b. pnpm verify-ts-release pattern (PR #13061): REAL clean-prefix npm install,
  // Consumer installation: only the complete product tarball goes in.
  // Bundled internals are not on npm at all; @anysearch-cli/embedding is an
  // optional peer (peerDependenciesMeta.optional) so npm must NOT auto-install
  // it — its absence here is the assertion, not a defect.
  const installPrefix = path.join(tmpDir, "install-prefix");
  fs.mkdirSync(installPrefix, { recursive: true });
  fs.writeFileSync(path.join(installPrefix, "package.json"),
    JSON.stringify({ name: "ans-ship-gate-install-smoke", private: true }, null, 2),
    "utf8"
  );
  const tgzAll = fs
    .readdirSync(tgzDir)
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => path.join(tgzDir, f));
  const tgzApps = tgzAll.filter((f) => /anysearch-cli-cli-/.test(f));
  const tgzEmb = tgzAll.find((f) => /anysearch-cli-embedding-/.test(f));
  if (tgzApps.length !== 1) fail(`install-prefix: expected one complete product tarball, got ${tgzApps.length}`);
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  await run(npmCmd,
    [
      "install",
      "--prefix",
      installPrefix,
      "--ignore-scripts=false",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      ...tgzApps,
    ],
    { stdio: "pipe" }
  );
  // Consumer-real install closure: apps present, bundled internals + the
  // optional peer ABSENT (proof the bundling and peer-optional shape hold).
  const nmDir = path.join(installPrefix, "node_modules");
  for (const sub of ["@anysearch-cli/cli"]) {
    if (!fs.existsSync(path.join(nmDir, sub))) {
      fail(`install-prefix: ${sub} missing after npm install`);
    }
  }
  for (const sub of ["@anysearch-cli/mcp", "@anysearch-cli/plugin", "@anysearch-cli/kernel", "@anysearch-cli/store", "@anysearch-cli/retriever", "@anysearch-cli/embedding"]) {
    if (fs.existsSync(path.join(nmDir, sub))) {
      fail(`install-prefix: ${sub} present — bundled internals must not be install-closure members`);
    }
  }
  // bin links land in <prefix>/node_modules/.bin/
  const binDir = path.join(nmDir, ".bin");
  const binNames = process.platform === "win32" ? ["ans.cmd", "ans-mcp.cmd"] : ["ans", "ans-mcp"];
  for (const b of binNames) {
    if (!fs.existsSync(path.join(binDir, b))) {
      fail(`install-prefix: bin ${b} missing after npm install`);
    }
  }
  await verifyInstalledProduct(installPrefix, (name, cond, detail) => {
    // Throw so the verifier and this gate can run their cleanup in finally.
    if (!cond) throw new Error(name + (detail ? ": " + detail : ""));
    report("pass", name);
  });
  report("pass", "one complete product installed; internal libraries and optional embedding absent; bins linked");

  // 4c.: peer-optional dual-install — npm install of the embedding
  // tarball alongside the apps lands it at the shared node_modules root and
  // the bundled import("@anysearch-cli/embedding") in the installed cli resolves.
  if (!tgzEmb) fail("install-prefix: embedding tarball missing for peer-optional leg");
  await run(npmCmd,
    [
      "install",
      "--prefix",
      installPrefix,
      "--ignore-scripts=false",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      tgzEmb,
    ],
    { stdio: "pipe" }
  );
  if (!fs.existsSync(path.join(nmDir, "@anysearch-cli", "embedding", "dist", "index.js"))) {
    fail("install-prefix: @anysearch-cli/embedding not installed at shared root after explicit peer install");
  }
  const peerRes = spawnSync(process.execPath,
    ["--input-type=module", "-e", "import('@anysearch-cli/embedding').then(m=>console.log('PEER_OK',typeof m.embedText)).catch(e=>{console.error('PEER_FAIL',e.message);process.exit(1)})"],
    { cwd: path.join(nmDir, "@anysearch-cli", "cli"), encoding: "utf8" }
  );
  if (peerRes.status !== 0 || !(peerRes.stdout ?? "").includes("PEER_OK")) {
    fail("install-prefix: import('@anysearch-cli/embedding') not resolvable from installed cli — " + String((peerRes.stderr ?? peerRes.stdout ?? "")).slice(0, 300));
  }
  report("pass", "peer-optional dual-install ok (@anysearch-cli/embedding at shared root, import resolves from installed cli)");
}


// ---------------------------------------------------------------------------
// Step 6 — + D7 T0 smoke probe: boot CLI with seeded preference,
// assert first user message contains <user_preferences> block.
// Blocking: the injected projection must be visible in `ans pref list` output;
// and `pref --help` must mention the XML wrapper so we know Step 4 landed.
// ---------------------------------------------------------------------------
async function stepT0Smoke(tmpDir) {
  report("info", "step 6: T0 smoke probe");

  const cliDist = path.join(ROOT, "apps", "cli", "dist", "index.js");
  if (!fs.existsSync(cliDist)) {
    fail(`CLI dist missing at ${cliDist} (step 3 builds it; with --skip-turbo, pack's prepack must have built it)`);
  }

  // Pref help smoke: process alive, pref command listed, XML wrapper named.
  const prefHelp = spawn(process.execPath, [cliDist, "pref", "--help"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buf = "";
  prefHelp.stdout.on("data", (d) => (buf += d.toString("utf8")));
  prefHelp.stderr.on("data", () => { });
  const code = await new Promise((r) => prefHelp.on("close", r));
  if (code !== 0) {
    fail(`pref --help exited ${code}; expected 0`);
  }
  if (!buf.includes("<user_preferences")) {
    fail("pref --help output missing <user_preferences> wrapper");
  }
  if (!buf.includes("remember") || !buf.includes("forget")) {
    fail("pref --help output missing remember/forget subcommands");
  }
  report("pass", "T0 smoke probe: pref --help alive, <user_preferences> wrapper documented");

  // Injection chain static assertion:
  // memory-pipeline.ts must contain the <user_preferences> prefix injection code.
  const mpPath = path.join(ROOT, "packages", "kernel", "src", "memory-pipeline.ts");
  const mpSrc = fs.readFileSync(mpPath, "utf8");
  if (!mpSrc.includes("<user_preferences")) {
    fail("memory-pipeline.ts missing <user_preferences> Stage-1 injection");
  }
  report("pass", "memory-pipeline.ts Stage-1 <user_preferences> injection present");
}
// ---------------------------------------------------------------------------
// Step 7 —: memory eval harness gate (fail-closed three metrics;
// LLM judge channel deliberately NOT in ship-gate).
// ---------------------------------------------------------------------------
async function stepMemoryEval() {
  report("info", "step 7: memory eval harness gate");
  const outDir = path.join(ROOT, ".ship-gate");
  fs.mkdirSync(outDir, { recursive: true });
  // the gate is offline-deterministic. The vector-arm slice
  // is excluded here (it needs the embedding model) and re-established by the CI test-online job
  // (.github/workflows/ci.yml). The dataset fingerprint is unaffected (runAll keeps it full).
  const evalArgs = ["--import", "tsx", path.join("src", "eval", "cli.ts"), "--out", outDir, "--offline"];
  if (overrideReason !== undefined) evalArgs.push("--override", overrideReason);
  // regular CI/merge runs are observational grade; decision grade is reserved
  // for the release workflow (release.yml). No --decision here, and no OF look is ever consumed.
  const res = await new Promise((resolve) => {
    const child = spawn(process.execPath,
      evalArgs,
      // the merge gate never consumes a preregistered OF look.
      { cwd: path.join(ROOT, "packages", "store"), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ANS_EVAL_NO_LOOK: "1" } }
    );
    let buf = "";
    child.stdout.on("data", (d) => (buf += d.toString("utf8")));
    child.stderr.on("data", (d) => (buf += d.toString("utf8")));
    child.on("close", (code) => resolve({ code, buf }));
  });
  if (res.code === 2) {
    const tail = res.buf.trim().split("\n").slice(-8).join("\n");
    failUnverifiable("memory-eval gate exited 2 (unverifiable/inconclusive)\n" + tail);
  }
  if (res.code !== 0) {
    const tail = res.buf.trim().split("\n").slice(-8).join("\n");
    fail("memory-eval gate exited" + res.code + " (0=pass/warn / 1=publish-red / 2=unverifiable / 12=fingerprint mismatch)\n" + tail);
  }
  const reportPath = path.join(outDir, "eval-report.json");
  const mdPath = path.join(outDir, "eval-report.md");
  if (!fs.existsSync(reportPath) || !fs.existsSync(mdPath)) {
    fail("memory-eval artifacts missing (.ship-gate/eval-report.{json,md})");
  }
  let rep;
  try {
    rep = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch (e) {
    fail("eval-report.json unreadable: " + String(e && e.message));
  }
  if (rep.totals.failed !== 0) {
    fail("memory-eval: " + rep.totals.failed + " golden case(s) failed — see .ship-gate/eval-report.md");
  }
  // a decision-grade failed integrity verdict is publish-red. Observational runs
  // remain report-only; the eval CLI only sets failed on a decision run.
  const integrityContract = evalIntegrityCheck(rep);
  if (!integrityContract.ok) fail(integrityContract.detail);
  report("info", "memory-eval integrity contract: " + integrityContract.detail);
  if (typeof rep.datasetFingerprint !== "string" || rep.datasetFingerprint.length !== 16) {
    fail("memory-eval report lacks 16-hex dataset fingerprint");
  }
  // report is contract — the attribution zone must exist even at zero state.
  {
    const z = rep.metrics && rep.metrics.attribution;
    const need = ["supported", "uncertain", "unsupported", "supportedPrecision", "unsupportedRecall", "totalClaims", "judgeEnhanced", "confusion"];
    if (!z || typeof z !== "object") fail("memory-eval report missing metrics.attribution zone (fail-closed)");
    const missing = need.filter((k) => !(k in z));
    if (missing.length) fail("memory-eval attribution zone missing keys: " + missing.join(", "));
    report("pass", "memory-eval attribution zone present (zero-state observation period)");
  }
  // relation zone must exist (fail-closed shape guard; its sub-metrics are observational).
  {
    const z = rep.metrics && rep.metrics.relation;
    const need = ["noEdgeChecks", "noEdgeViolations", "hopChecks", "hopHits", "hopHitRate", "tel"];
    if (!z || typeof z !== "object") fail("memory-eval report missing metrics.relation zone (fail-closed)");
    const missing = need.filter((k) => !(k in z));
    if (missing.length) fail("memory-eval relation zone missing keys: " + missing.join(", "));
    report("pass", "memory-eval relation zone present (noEdge=" + z.noEdgeChecks + " hop=" + z.hopChecks + ")");
  }
  // Phase-2: semantic serve zone (regressions fail-closed) + forget zone shape guards.
  {
    const zm = rep.metrics && rep.metrics.semantic;
    if (!zm || typeof zm !== "object") fail("memory-eval report missing metrics.semantic zone (fail-closed)");
    for (const k of ["queries", "hits", "served"]) if (!(k in zm)) fail("memory-eval semantic zone missing" + k);
    if (!("regressions" in zm)) fail("memory-eval semantic zone missing regressions key (Phase-2)");
    if (zm.regressions !== 0) fail("memory-eval semantic-arm regressions=" + zm.regressions + " — fail-closed (Phase-2)");
    const zf = rep.metrics && rep.metrics.forget;
    if (!zf || typeof zf !== "object") fail("memory-eval report missing metrics.forget zone (fail-closed)");
    for (const k of ["archiveChecks", "archives", "undoRestores", "dryRunExact"]) if (!(k in zf)) fail("memory-eval forget zone missing" + k);
    if (zf.archiveChecks > 0 && zf.dryRunExact !== zf.archiveChecks) fail("forget dry-run predictions not exact: " + zf.dryRunExact + "/" + zf.archiveChecks);
    if (zf.archiveChecks > 0 && zf.undoRestores === 0) fail("forget undo restores absent despite archives");
    report("pass", "memory-eval semantic serve + forget zones present (sem queries=" + zm.queries + " forget archives=" + zf.archives + ")");
  }
  // step 7 + E3: observational zone presence is fail-closed (report-as-contract);
  // the VALUES inside are never gated (N1, Goodhart clause in _Avoid_ 1).
  {
    const z = rep.metrics && rep.metrics.observational;
    if (!z || typeof z !== "object") failUnverifiable("memory-eval report missing metrics.observational zone (E3 fail-closed)");
    if (z.schema !== "anysearch/observational@1") failUnverifiable("observational zone schema drift: " + z.schema);
    for (const k of ["accessAge", "tauScan", "bgnbd", "revival", "undoReentryEvents", "dayBucketDefinition", "eventWriteFailures", "armDeltas", "maxLexicalOverlap", "exclusiveHits", "nativeScoresMissing"]) if (!(k in z)) failUnverifiable("observational zone missing" + k);
    // Eval path is E3 report-only (D7 3-streak retired; durable-DB switch-run owns real PSI/escalation).
    report("pass", "memory-eval observational zone present (values never gated; D7 streak retired on eval path)");
    // impl-plan 8: ship-gate reads switch state through the ledger (informational;
    // exit-code semantics unchanged — S0 data-absent boots must pass on both db shapes).
    const skipL = path.join(outDir, "skip-ledger.json");
    if (fs.existsSync(skipL)) {
      try {
        const sl2 = JSON.parse(fs.readFileSync(skipL, "utf8"));
        const st = sl2 && sl2.state && typeof sl2.state.phase === "string" ? sl2.state : null;
        report("info", "switch-state: phase" + (st ? st.phase : "S0 (pre-@3 ledger)") + (st && st.since ? " since" + st.since : "") + (st && st.transitionId ? " transitionId" + st.transitionId : ""));
      } catch (e) {
        const qHint = skipL.replace(/\.json$/, ".quarantined-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json");
        report("info", "switch-state: ledger unreadable — move aside to preserve evidence (mv " + skipL + " " + qHint + "): " + String(e && e.message ? e.message : e));
      }
    } else {
      report("info", "switch-state: no ledger yet — phase S0 (boot)");
    }

  }
  // (carries): fingerprint single-flip — report fingerprint must equal the committed baseline.
  {
    const blPath = path.join(ROOT, "packages/store/eval-baseline.json");
    const bl = JSON.parse(fs.readFileSync(blPath, "utf8"));
    if (bl.fingerprint !== rep.datasetFingerprint) fail("fingerprint drift: report" + rep.datasetFingerprint + " != baseline" + bl.fingerprint + " (run eval --calibrate, commit baseline)");
    report("pass", "eval fingerprint matches baseline (" + rep.datasetFingerprint + ")");
  }
  // three-tier gain gate (fail-closed) + holdout fingerprint cross-check + WARN ledger.
  {
    const blPath = path.join(ROOT, "packages/store/eval-baseline.json");
    const bl = JSON.parse(fs.readFileSync(blPath, "utf8"));
    if (typeof bl.holdoutFingerprint !== "string" || bl.holdoutFingerprint !== rep.holdoutFingerprint) {
      fail("holdout fingerprint mismatch: report" + rep.holdoutFingerprint + " vs baseline" + (bl.holdoutFingerprint ?? "<absent>") + " — run eval --calibrate");
    }
    const gc = rep.gate && rep.gate.gainConclusion;
    if (!gc || typeof gc !== "object" || !gc.tier) fail("memory-eval report missing gate.gainConclusion (fail-closed)");
    const ledgerPath = path.join(outDir, "gain-ledger.json");
    const ledger = readGainLedger(ledgerPath);
    if (gc.tier === "red") {
      writeGainLedger(ledgerPath, applyTier(ledger, "red", new Date().toISOString(), gc.look));
      fail("gain gate RED (proven-negative): " + (gc.reasons || []).join(" | "));
    }
    if (gc.tier === "warn") {
      applyTier(ledger, gc.tier, new Date().toISOString(), gc.look);
      const streak = ledger.consecutiveWarn;
      const terminalUnproven = mustFail(ledger) || gc.look > gc.kMax;
      if (terminalUnproven) {
        applyResolution(ledger, "demote", new Date().toISOString(), "r49 governance amendment: relation-arm unproven-positive, demote to observance");
        writeGainLedger(ledgerPath, ledger);
        report("pass", "gain gate demoted to observance (verdict=unproven-positive, disposition=demote, look" + gc.look + "/" + gc.kMax + "): " + ((gc.reasons || [])[0] ?? ""));
      } else {
        writeGainLedger(ledgerPath, ledger);
        report("pass", "gain gate WARN (streak" + streak + "/" + WARN_STREAK_LIMIT + "): " + ((gc.reasons || [])[0] ?? ""));
      }
    } else {
      writeGainLedger(ledgerPath, applyTier(ledger, gc.tier, new Date().toISOString(), gc.look));
      report("pass", "gain gate GREEN (look" + gc.look + "/" + gc.kMax + ", spent alpha" + Number(gc.spentAlpha).toFixed(6) + ")");
    }
  }
  report("pass", "memory-eval: " + rep.totals.passed + "/" + rep.totals.cases + " cases PASS, fingerprint=" + rep.datasetFingerprint + ", passRate=" + rep.metrics.passRate);
}

// ---------------------------------------------------------------------------
// Step 7b — emergency ship override governance
// ---------------------------------------------------------------------------
async function stepOverrideGovernance() {
  report("info", "step 7b: emergency ship override verifier");
  const outDir = path.join(ROOT, ".ship-gate");
  const reportPath = path.join(outDir, "eval-report.json");
  const verifier = path.join(ROOT, "packages", "store", "src", "eval", "override-verifier.ts");
  const base = ["--import", "tsx", verifier];

  if (overrideReason !== undefined) {
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    await run(process.execPath, [
      ...base,
      "record",
      "--ledger", outDir,
      "--dataset-fingerprint", report.datasetFingerprint,
      "--holdout-fingerprint", report.holdoutFingerprint,
      "--reason-code", overrideReason,
      "--gate-report", reportPath,
    ], { cwd: path.join(ROOT, "packages", "store") });
    await run(process.execPath, ["--import", "tsx", "src/eval/cli.ts", "--calibrate"], {
      cwd: path.join(ROOT, "packages", "store"),
    });
    report("pass", "override verifier recorded emergency override and forced rebaseline for" + overrideReason);
    return;
  }

  if (acknowledgeLate) {
    await run(process.execPath, [
      ...base,
      "acknowledge-late",
      "--ledger", outDir,
    ], { cwd: path.join(ROOT, "packages", "store") });
    report("pass", "override verifier recorded late acknowledgement");
    return;
  }

  await run(process.execPath, [...base, "status", "--ledger", outDir], { cwd: path.join(ROOT, "packages", "store") });
  report("info", "override ledger status valid; no override action requested");
}

// ---------------------------------------------------------------------------
// Step 8 — stdio MCP initialize smoke: resolves and kills on initialize result;
// any exit before that rejects the gate (child.on("exit") -> reject).
// ---------------------------------------------------------------------------
async function stepMcpInitialize() {
  report("info", "step 8: spawn plugin MCP over stdio, assert initialize result");

  const mcpEntry = path.join(ROOT, MCP_MAIN);
  if (!fs.existsSync(mcpEntry)) {
    fail(`MCP entry missing at ${mcpEntry} (step 3 builds it; with --skip-turbo, pack's prepack must have built it)`);
  }

  const req = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "ship-gate", version: "0.0.1" },
    },
  };

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpEntry, "--transport", "stdio"], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "inherit"],
    });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP initialize timed out after 15s"));
    }, 15_000);

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            clearTimeout(timer);
            child.kill();
            report(
              "pass",
              `MCP initialize: server=${msg.result.serverInfo?.name} v${msg.result.serverInfo?.version}`
            );
            resolve();
            return;
          }
        } catch {
          // ignore non-JSON noise on stdout
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`plugin MCP exited early with code ${code}`));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(JSON.stringify(req) + "\n");
  });
}

// ---------------------------------------------------------------------------
// Step 8b —: packaged CLI/MCP trace round-trip and durable SQLite
// schema smoke. No network or provider keys are required; the verifier expects
// fail-open operation traces, not successful upstream retrieval.
// ---------------------------------------------------------------------------
async function stepObservationSmoke() {
  report("info", "step 8b: packaged CLI/MCP observation smoke");
  await run(process.execPath, [path.join(ROOT, "scripts", "verify-observation.mjs")], { stdio: "pipe" });
  report("pass", "packaged CLI/MCP observation trace round-trip green");
}

// ---------------------------------------------------------------------------
// Step 9 — fail-open: server must boot + respond to initialize even with NO
// ANYSEARCH_* / TAVILY_* / EXA_* / ANS_* env set. Server-level fail-fast is
// github-mcp-server convention (exit non-zero + stderr) — but our env vars are
// tool-level (retriever providers check them per-call), so server MUST boot
// and answer initialize. This is the contract: dead env = empty
// data, not dead protocol.
// ---------------------------------------------------------------------------
async function stepFailOpenBoot() {
  report("info", "step 9: spawn MCP with scrubbed env, assert fail-open boot");

  const mcpEntry = path.join(ROOT, MCP_MAIN);
  const req = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "ship-gate-failopen", version: "0.0.1" },
    },
  };

  // Scrub anything that looks like an anysearch/provider env key.
  const scrubbed = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(ANYSEARCH|ANS|TAVILY|EXA|CONTEXT_MODE|OMEGA|SERP|BRAVE|GOOGLE)_/i.test(k)) continue;
    scrubbed[k] = v;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpEntry, "--transport", "stdio"], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: scrubbed,
    });
    let buf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("fail-open boot: initialize timed out after 15s (env scrub too aggressive?)"));
    }, 15_000);

    child.stderr.on("data", (d) => (stderrBuf += d.toString("utf8")));
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            clearTimeout(timer);
            child.kill();
            if (!stderrBuf.includes("stdio transport ready")) {
              reject(new Error(
                  `fail-open boot: expected stderr "stdio transport ready" notice, got: ${stderrBuf.slice(0, 300)}`
                )
              );
              return;
            }
            report(
              "pass",
              `fail-open boot ok: env scrubbed -> initialize green + stderr notice (server=${msg.result.serverInfo?.name} v${msg.result.serverInfo?.version})`
            );
            resolve();
            return;
          }
        } catch {
          // non-JSON line on stdout
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fail-open boot: MCP exited early with code ${code}; stderr tail: ${stderrBuf.slice(-400)}`));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(JSON.stringify(req) + "\n");
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const rawArgs = process.argv.slice(2);
const args = new Set(rawArgs);
const skipMatrix = args.has("--skip-matrix");
const quick = args.has("--quick");
const skipTurbo = args.has("--skip-turbo");
const overrideIdx = rawArgs.indexOf("--override");
const overrideReason = overrideIdx >= 0 ? rawArgs[overrideIdx + 1] : undefined;
const acknowledgeLate = args.has("--acknowledge-late");
if (overrideIdx >= 0 && (!overrideReason || !SHIP_OVERRIDE_REASON_CODES.includes(overrideReason))) {
  process.stderr.write("ship-gate: --override requires one of" + SHIP_OVERRIDE_REASON_CODES.join(", ") + "\n");
  process.exit(2);
}

(async () => {
  reportStep("step_0_invariants");
  stepZeroInvariants();
  reportStep("step_1_static_assertions");
  stepStaticAssertions();
  stepDocClaims();
  await stepValidateDomains();
  reportStep("step_2_turbo");
  if (quick || skipTurbo) {
    report("skip", "step 3: turbo check / test / build — " +
      (quick ? "--quick" : "--skip-turbo") + " (publishable apps still build via prepack during pack)");
  } else {
    await stepBuildAndTest();
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anysearch-ship-gate-"));
  let preserveInstall = false;
  try {
    reportStep("step_3_pack");
    const tgzDir = await stepPack(tmpDir);
    reportStep("step_4b_mcp_dist_graph");
    stepMcpDistGraph();
    if (!quick) { reportStep("step_4_install_verify"); await stepInstallVerify(tgzDir, tmpDir, { skipMatrix }); }
    reportStep("step_4_5_t0_smoke");
    await stepT0Smoke(tmpDir);

    reportStep("step_4_6_memory_eval");
    await stepMemoryEval();
    await stepOverrideGovernance();
    reportStep("step_5_mcp_stdio");
    await stepMcpInitialize();
    await stepObservationSmoke();
    reportStep("step_9_fail_open_boot");
    await stepFailOpenBoot();
    report("info", "cross-OS native loading covered by CI native-smoke.yml 4-job matrix");
    report("pass", "ship gate green — ready to tag the next release");
    flushReportEntries("pass");
  } catch (error) {
    if (error.code === PROBE_CLEANUP_FAILED) {
      preserveInstall = true;
      report("fail", "probe cleanup incomplete; kept temporary installation: " + tmpDir);
    }
    throw error;
  } finally {
    if (!preserveInstall) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((err) => {
  report("fail", err.message);
  flushReportEntries("fail");
  process.exit(1);
});

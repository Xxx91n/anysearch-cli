#!/usr/bin/env node
// scripts/validate-domains.mjs
//
// — Domain Schema Validation Acceptance step 1.5 (blocking).
// Scans domains/*.toml (or the directory passed as argv[2]), parses with
// smol-toml (a root devDependency, so the static import below resolves it with
// no extra dependency), applies the compaction guards from the domain schema,
// exits 1 with file:line on any violation.
//
// Guards enforced:
// - compaction.lowWatermark as absolute number must be >= 50000
// (Anthropic 50K hard floor);
// - compaction.lowWatermark as {fraction} must land in (0,1);
// - compaction.reuseCap must be a finite number >= 1;
// - compaction.sufficiencyMaxRerounds must be an integer in 0..3 (#493; 0 turns
// the reround off);
// - compaction unknown keys (a typo used to read as "not set", #493);
// - sources.weights: Record keyed by registered provider id (exa/tavily/anysearch),
// each a finite number > 0 (config errors fail fast).
// - unknown top-level sections beyond schema (fail-fast, voodoo avoidance).
//
// Exit codes: 0 = all green (or no domains found → skip), 1 = violation.
// stdlib + smol-toml only (zero new dependencies).

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The directory is overridable so a test can point these rules at a fixture
// tree and prove they still match the loader; the release gate calls it with no
// argument and gets the repo's domains/.
const ARG_DIR = process.argv[2];
const DOMAINS_DIR = ARG_DIR ? path.resolve(ARG_DIR) : path.join(ROOT, "domains");

// smol-toml is declared in the root devDependencies; the static import resolves
// through the normal walk up to the repo root (no createRequire involved).
import { parse as parseToml } from "smol-toml";

const ANSI = process.stdout.isTTY
  ? { green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", reset: "\x1b[0m" }
  : { green: "", red: "", yellow: "", reset: "" };

function fail(msg) {
  process.stdout.write(`${ANSI.red}[fail]${ANSI.reset} ${msg}\n`);
  process.exit(1);
}
function pass(msg) {
  process.stdout.write(`${ANSI.green}[pass]${ANSI.reset} ${msg}\n`);
}
function info(msg) {
  process.stdout.write(`${ANSI.yellow}[info]${ANSI.reset} ${msg}\n`);
}

// An explicit directory that is wrong is a caller mistake, not an absent repo
// domains/: falling through to the "skip" branch below would turn a typo green
// on a blocking gate. Only the no-argument form may skip.
if (ARG_DIR) {
  let stat;
  try {
    stat = fs.statSync(DOMAINS_DIR);
  } catch {
    fail(`domains path not found: ${DOMAINS_DIR}`);
  }
  if (!stat.isDirectory()) {
    fail(`domains path is not a directory: ${DOMAINS_DIR}`);
  }
} else if (!fs.existsSync(DOMAINS_DIR)) {
  info("domains/ not present — skip (allows absent)");
  process.exit(0);
}

const files = fs
  .readdirSync(DOMAINS_DIR)
  .filter((f) => f.endsWith(".toml"))
  .sort();

if (files.length === 0) {
  // An explicit directory must have something to check. A real-but-wrong path
  // (docs/, providers/) would otherwise read as "nothing to do" and turn a
  // blocking gate green — the same hole as a misspelled path.
  if (ARG_DIR) fail(`no *.toml files in ${DOMAINS_DIR}`);
  info("no domains/*.toml — skip");
  process.exit(0);
}

const KNOWN_TOP = new Set([
  "name",
  "description",
  "base",
  "settings",
  "prompts",
  "skills",
  "sources",
  "rag",
  "hooks",
  "compaction",
  "budget",
  "research",
]);

function lineOf(src, needle) {
  const idx = src.indexOf(needle);
  if (idx < 0) return 0;
  return src.slice(0, idx).split("\n").length;
}

// `lineOf` is a substring scan, so it cannot find a top-level `research = 0`:
// the first hit would be the word in a comment or a description string, and the
// gate would blame that line. Anchor the key at the start of its own line.
function keyLine(src, name) {
  const m = src.match(new RegExp("^[ \\t]*" + name + "[ \\t]*=", "m"));
  return m ? src.slice(0, m.index).split("\n").length : 0;
}

// A section written as a top-level key (`research = 0`) has no `[research]`
// header to point at, so the header lookup returns 0 and the gate would report
// "file:0". Fall back to the key's own line there; a real header still wins.
function sectionLine(src, name) {
  return lineOf(src, "[" + name + "]") || keyLine(src, name);
}

for (const file of files) {
  const abs = path.join(DOMAINS_DIR, file);
  const src = fs.readFileSync(abs, "utf8");
  let doc;
  try {
    doc = parseToml(src);
  } catch (e) {
    fail(`${file}: TOML parse error — ${e.message}`);
  }
  if (!doc || typeof doc !== "object") fail(`${file}: parsed TOML is not a table`);

  // Unknown top-level keys → fail-fast (avoid voodoo fields).
  for (const k of Object.keys(doc)) {
    if (!KNOWN_TOP.has(k)) {
      fail(`${file}:${lineOf(src, k)} unknown top-level key "${k}"`);
    }
  }

  // sources.weights — Record keyed by registered provider id, finite number > 0.
  // Config errors fail fast (file:line); provider runtime failures stay fail-open (engine).
  const w = doc.sources?.weights;
  if (w !== undefined) {
    const REGISTERED = ["exa", "tavily", "anysearch"];
    const ln = lineOf(src, "weights");
    if (typeof w !== "object" || w === null || Array.isArray(w)) {
      fail(`${file}:${ln} sources.weights must be a table keyed by provider id`);
    }
    for (const [k, v] of Object.entries(w)) {
      if (!REGISTERED.includes(k)) {
        fail(`${file}:${lineOf(src, k)} sources.weights unknown provider id "${k}" (registered: ${REGISTERED.join(", ")})`);
      }
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        fail(`${file}:${lineOf(src, k)} sources.weights.${k} must be a finite number > 0`);
      }
    }
  }

  const c = doc.compaction;
  if (c !== undefined) {
    if (typeof c !== "object" || c === null || Array.isArray(c)) {
      fail(`${file}:${sectionLine(src, "compaction")} [compaction] must be a table`);
    }
    // #493: a misspelled key used to be indistinguishable from "not set".
    // Mirrors packages/store/src/domain-schema.ts validate(); this script has no
    // TS dependency, so the key list, the bound and the rule text live twice
    // (keep both sides in sync).
    const MAX_SUFFICIENCY_REROUNDS = 3;
    const COMPACTION_KEYS = ["model", "lowWatermark", "reuseCap", "sufficiencyMaxRerounds"];
    // Collect every unknown key before failing: the message says "key(s)", and
    // store's validate() reports them together, so both sides name the same set.
    const unknownCompactionKeys = Object.keys(c).filter((k) => !COMPACTION_KEYS.includes(k));
    if (unknownCompactionKeys.length > 0) {
      fail(`${file}:${lineOf(src, unknownCompactionKeys[0])} compaction unknown key(s) ${unknownCompactionKeys.map((k) => JSON.stringify(k)).join(", ")} — supported keys: ${COMPACTION_KEYS.join(", ")}`);
    }
    if (c.lowWatermark !== undefined) {
      const ln = lineOf(src, "lowWatermark");
      if (typeof c.lowWatermark === "number") {
        if (!Number.isFinite(c.lowWatermark) || c.lowWatermark < 50000) {
          fail(
            `${file}:${ln} compaction.lowWatermark=${c.lowWatermark} must be >= 50000 (Anthropic 50K floor)`
          );
        }
      } else if (typeof c.lowWatermark === "object" && c.lowWatermark !== null) {
        const f = c.lowWatermark.fraction;
        if (typeof f !== "number" || !(f > 0 && f < 1)) {
          fail(
            `${file}:${ln} compaction.lowWatermark.fraction=${String(f)} must be in (0,1)`
          );
        }
      } else {
        fail(`${file}:${ln} compaction.lowWatermark must be number or {fraction}`);
      }
    }
    if (c.reuseCap !== undefined) {
      const ln = lineOf(src, "reuseCap");
      if (typeof c.reuseCap !== "number" || !Number.isFinite(c.reuseCap) || c.reuseCap < 1) {
        fail(`${file}:${ln} compaction.reuseCap=${String(c.reuseCap)} must be a finite number >= 1`);
      }
    }
    if (c.model !== undefined && typeof c.model !== "string") {
      fail(`${file}:${lineOf(src, "model")} compaction.model must be a string`);
    }
    // #493: "3" used to be coerced by the loop bound, and NaN ran zero rounds
    // after paying for the gap model call. Design: default 1, at most 3 — every
    // round is a real internal search, so the count stays small.
    if (c.sufficiencyMaxRerounds !== undefined) {
      const v = c.sufficiencyMaxRerounds;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_SUFFICIENCY_REROUNDS) {
        // Echo strings quoted: a bare 3 reads as the valid number being rejected.
        const shown = typeof v === "string" ? JSON.stringify(v) : String(v);
        fail(`${file}:${lineOf(src, "sufficiencyMaxRerounds")} compaction.sufficiencyMaxRerounds=${shown} must be an integer in 0..${MAX_SUFFICIENCY_REROUNDS} (0 turns the reround off)`);
      }
    }
  }

  // #187: [budget] — optional section; missing fields mean "no cap", explicit 0
  // is a legal "reject everything" cap. Validate shape + fail-fast unknown keys.
  // Mirrors packages/store/src/domain-schema.ts validate(); this script has no
  // TS dependency, so the key list is intentionally duplicated (keep in sync).
  const b = doc.budget;
  if (b !== undefined) {
    if (typeof b !== "object" || b === null || Array.isArray(b)) {
      fail(`${file}:${sectionLine(src, "budget")} [budget] must be a table`);
    }
    const BUDGET_KEYS = ["tokenCap", "usdCap", "callCap", "outputReserveTokens"];
    for (const k of Object.keys(b)) {
      if (!BUDGET_KEYS.includes(k)) {
        fail(`${file}:${lineOf(src, k)} unknown budget key "${k}" (supported: ${BUDGET_KEYS.join(", ")})`);
      }
      const v = b[k];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        fail(`${file}:${lineOf(src, k)} budget.${k} must be a finite number >= 0`);
      }
      if (k !== "usdCap" && !Number.isInteger(v)) {
        fail(`${file}:${lineOf(src, k)} budget.${k} must be an integer >= 0`);
      }
    }
  }

  // #996: [research] — optional section, both keys optional, so an empty one is
  // legal. Mirrors packages/store/src/domain-schema.ts validate(); this script
  // has no TS dependency, so the bounds live here too (keep both sides in sync —
  // the sync test drives both). The key list is derived from the bounds, the way
  // store's RESEARCH_CONFIG_KEYS is derived from RESEARCH_LIMITS: two parallel
  // lists drift, and the keys are nothing but the bounds' names.
  const r = doc.research;
  if (r !== undefined) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) {
      fail(`${file}:${sectionLine(src, "research")} [research] must be a table`);
    }
    const RESEARCH_BOUNDS = { maxSearches: { min: 1, max: 50 }, maxNoNewStreak: { min: 1, max: 10 } };
    const RESEARCH_KEYS = Object.keys(RESEARCH_BOUNDS);
    const unknownResearchKeys = Object.keys(r).filter((k) => !RESEARCH_KEYS.includes(k));
    if (unknownResearchKeys.length > 0) {
      fail(`${file}:${lineOf(src, unknownResearchKeys[0])} research unknown key(s) ${unknownResearchKeys.map((k) => JSON.stringify(k)).join(", ")} — supported keys: ${RESEARCH_KEYS.join(", ")}`);
    }
    for (const k of RESEARCH_KEYS) {
      const v = r[k];
      if (v === undefined) continue;
      const bounds = RESEARCH_BOUNDS[k];
      if (typeof v !== "number" || !Number.isInteger(v) || v < bounds.min || v > bounds.max) {
        // Echo strings quoted: a bare 6 reads as the valid number being rejected.
        const shown = typeof v === "string" ? JSON.stringify(v) : String(v);
        fail(`${file}:${lineOf(src, k)} research.${k}=${shown} must be an integer in ${bounds.min}..${bounds.max}`);
      }
    }
  }

  pass(`${file} OK`);
}

pass(`validate-domains green (${files.length} file(s))`);

// impl plan step 7: runner self-check (path 1/3).
// Verifies: golden set shape, runCase pass on golden spec, stage attribution on failure, metrics, fingerprint stability.
import { GOLDEN_CASES, OFFLINE_EXCLUDED_GROUPS, offlineCases } from "../src/eval/golden-cases";
import { computeMetrics, datasetFingerprint, runCase, runAll, NON_ANCHOR_MEMORY_ARMS, MEMORY_ARM_ROLES } from "../src/eval/runner";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

async function main() {
  // Shape: 128 cases (: +5 INJECT probes), 15 groups, every op has a stage.
  assert(GOLDEN_CASES.length === 128, "128 golden cases (got " + GOLDEN_CASES.length + ")");
  const groups = new Set(GOLDEN_CASES.map((c) => c.group));
  assert(groups.size === 15, "15 groups (got " + groups.size + ")");
  // Every measured side arm gates; adding a non-gating label (e.g. content)
  // to the measured set must fail here rather than silently becoming WARN-only.
  assert(NON_ANCHOR_MEMORY_ARMS.every((a) => MEMORY_ARM_ROLES[a] === "critical"),
    "every NON_ANCHOR arm has a critical role");
  assert(GOLDEN_CASES.every((c) => c.ops.every((o) => typeof o.stage === "string")), "every op carries a stage");

  // Fingerprint stable across calls, changes when dataset changes.
  const fp1 = datasetFingerprint(GOLDEN_CASES);
  const fp2 = datasetFingerprint(GOLDEN_CASES);
  assert(fp1 === fp2 && fp1.length === 16, "fingerprint stable 16-hex");
  const mutated = GOLDEN_CASES.map((c) => ({ ...c }));
  mutated[0]!.id = "tampered";
  assert(datasetFingerprint(mutated) !== fp1, "fingerprint changes on dataset mutation");

  // Full golden suite passes as-is (this IS the calibration assert).
  // default (offline) suite drops the vector-arm group; test:online covers it.
  const report = await runAll(GOLDEN_CASES, { excludeGroups: OFFLINE_EXCLUDED_GROUPS });
  assert(report.totals.failed === 0, "all golden cases PASS (failed: " + report.cases.filter((c) => !c.passed).map((c) => c.id + "@" + c.failedStage).join(", ") + ")");
  assert(report.metrics.passRate === 1, "passRate 1.0");
  assert(report.totals.cases === offlineCases().length, "offline run covers the non-vector-arm slice (" + report.totals.cases + "/" + GOLDEN_CASES.length + ")");
  assert(Array.isArray(report.metrics.observational?.offlineExcludedGroups) && report.metrics.observational!.offlineExcludedGroups!.includes("semantic"), "offline exclusion is recorded in the observational zone (never silent)");
  assert(report.datasetFingerprint === fp1, "report fingerprint matches dataset");
{
  // r110 SP-: consumed track exposes REAL gate numbers + the data-absence signal.
  const ob = report.metrics.observational;
  assert(!!ob && ob.track === "consumed", "zone track = consumed (no fixture env)");
  assert(typeof ob!.dataAbsent === "boolean", "dataAbsent marker present");
  assert(typeof ob!.fixtureDefinitionHash === "string", "fixtureDefinitionHash pinned in zone");
  assert(ob!.dataAbsent === true, "golden run is structurally data-absent (single-run window can never reach 90d / 100 fittable units)");
  const bk = (ob!.bgnbd as { status?: string; reason?: string });
  assert(bk.status === "skipped" && String(bk.reason).includes("structural data absence"), "report zone labels the absence explicitly (SA-F-05)");
  assert(typeof ob!.armDeltas === "object" && ob!.armDeltas !== null, "armDeltas zone present");
  assert("maxLexicalOverlap" in ob!, "maxLexicalOverlap field registered");
  assert("exclusiveHits" in ob! && "nativeScoresMissing" in ob!, "web ledger skip fields registered");
}
  assert(Boolean(report.tierBreakdown.adversarial && report.tierBreakdown.hard), "tier breakdown present");
  assert(report.metrics.counts && typeof report.metrics.mrr === "number", "counts + mrr present");

  // Stage attribution: force a retrieve-stage failure, assert failedStage === retrieve.
  const broken = [{
    id: "t_broken", group: "supersession" as const, description: "forced retrieve failure",
    ops: [
      { op: "adjudicate" as const, stage: "adjudicate" as const, items: [{ url: "https://ex.com/x", title: "ttoken marker", snippet: "ttoken marker wording", source: "exa", evidence: 0.9, entity: "ttoken" }], expect: ["accept" as const] },
      { op: "search" as const, stage: "retrieve" as const, query: "ttoken", expectIncludesTitle: "definitely-absent-title" },
    ],
  }];
  const r = await runCase(broken[0]!);
  assert(!r.passed && r.failedStage === "retrieve", "retrieve failure attributed to retrieve stage (got " + r.failedStage + ")");

  // A secret-shaped correction key is an expected rejection, not a silent zero.
  const secretCorrection = [{
    id: "t_secret_correction", group: "supersession" as const, description: "secret correction is rejected",
    ops: [
      { op: "correct" as const, stage: "adjudicate" as const, key: "sk-abcdefghijklmnop", scope: "global", times: 1, expectRejectedReason: "secret" as const },
    ],
  }];
  const rejectedRun = await runCase(secretCorrection[0]!);
  assert(rejectedRun.passed, "secret correction is an expected rejection (got failed=" + rejectedRun.failedStage + ")");

  // Metrics: supersession success counts only supersede-expected ops.
  const m = computeMetrics(offlineCases(), report.cases);
  assert(m.supersessionSuccess === 1, "supersessionSuccess 1.0");
  assert(m.quarantineFalsePositiveRate === 0, "qfp 0.0");

  console.log("eval-runner.test.ts: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exit(1);
}
main();

// #778 (step 3): the five judgment calls, tested as decisions rather than as a
// pipeline. Every input is data — no sqlite, no model call, no report object —
// so each boundary the ticket names has a test that fails for one reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideClaimGate,
  decideCorrectionVerdict,
  decideOpAcceptance,
  decideRelationshipRoute,
  gateCluster,
  isExactRestatement,
  scoreDedup,
  type EpisodeRow,
  type SemanticRow,
} from "../src/consolidate";

const NOW = Date.parse("2026-12-02T00:00:00Z");
const OLD = "2020-01-01 00:00:00"; // far past every tau

function material(over: Partial<EpisodeRow> & { id: number }): EpisodeRow {
  return {
    entity: "acme",
    title: "Acme",
    snippet: "snippet " + over.id,
    content: null,
    url: "https://ex.com/" + over.id,
    created_at: OLD,
    last_accessed: null,
    access_count: 0,
    superseded_by: null,
    valid_until: null,
    hasBody: false,
    ...over,
  };
}

function semantic(over: Partial<SemanticRow> & { id: number }): SemanticRow {
  return {
    content: "Acme support runs weekdays.",
    source_episode_ids: "[]",
    embedding: null,
    ...over,
  };
}

// --- 1. the cluster gate: history, too little evidence, not due, trigger ----
test("a cluster of only superseded materials describes the past", () => {
  const gate = gateCluster([material({ id: 1, superseded_by: 2 }), material({ id: 2, valid_until: "2026-01-01 00:00:00" })], {
    nowMs: NOW,
    allowSingleEvidence: false,
  });
  assert.equal(gate.kind, "superseded");
  assert.equal(gate.duplicateSkipped, 0, "no dedupe runs once there is nothing live");
});

test("three versions of one URL are one material, not three sources", () => {
  const sameUrl = "https://ex.com/same";
  const gate = gateCluster(
    [material({ id: 1, url: sameUrl }), material({ id: 2, url: sameUrl }), material({ id: 3, url: sameUrl })],
    { nowMs: NOW, allowSingleEvidence: false },
  );
  assert.equal(gate.kind, "below-threshold");
  assert.equal(gate.duplicateSkipped, 2);
});

test("a duplicate beside two distinct materials is reported but does not block", () => {
  const gate = gateCluster(
    [
      material({ id: 1, url: "https://ex.com/a" }),
      material({ id: 2, url: "https://ex.com/a" }),
      material({ id: 3, url: "https://ex.com/b" }),
      material({ id: 4, url: "https://ex.com/c" }),
    ],
    { nowMs: NOW, allowSingleEvidence: false },
  );
  assert.equal(gate.kind, "trigger");
  if (gate.kind !== "trigger") return;
  assert.equal(gate.duplicateSkipped, 1);
  assert.equal(gate.liveEps.length, 3, "dedupe keeps one per URL");
  assert.equal(gate.liveRows.length, 4, "the pre-dedupe set is kept for retirement");
  // epsIds must carry the folded-away version: a later correction retires it too.
  assert.deepEqual(gate.epsIds, [1, 2, 3, 4]);
  assert.equal(gate.singleEvidence, false);
  assert.ok(Math.abs(gate.salience - 0.7) < 1e-9, "salience follows live count");
});

test("a fresh, often-read cluster is not due yet", () => {
  const gate = gateCluster(
    [
      material({ id: 1, created_at: "2026-12-01 00:00:00", access_count: 5 }),
      material({ id: 2, created_at: "2026-12-01 00:00:00", access_count: 5 }),
      material({ id: 3, created_at: "2026-12-01 00:00:00", access_count: 5 }),
    ],
    { nowMs: NOW, allowSingleEvidence: false },
  );
  assert.equal(gate.kind, "not-due");
});

test("one material is below threshold unless the single-evidence flag is on", () => {
  const one = [material({ id: 1 })];
  assert.equal(gateCluster(one, { nowMs: NOW, allowSingleEvidence: false }).kind, "below-threshold");
  const gate = gateCluster(one, { nowMs: NOW, allowSingleEvidence: true });
  assert.equal(gate.kind, "trigger");
  if (gate.kind !== "trigger") return;
  assert.equal(gate.singleEvidence, true);
});

// --- 2. the fidelity gate: three states, and the worst claim wins -----------
test("no classifier or a verifier-backed single is 'skipped', not 'accepted'", () => {
  const skipped = decideClaimGate({ claims: ["a fact"], evidence: [], skipped: true });
  assert.deepEqual(skipped, { kind: "skipped", confidence: 0.2 });
  const noClassifier = decideClaimGate({ claims: ["a fact"], evidence: [], skipped: false });
  assert.equal(noClassifier.kind, "skipped");
});

test("any unsupported claim rejects the whole cluster", () => {
  const verdicts = [{ label: "supported" as const, confidence: 0.9 }, { label: "unsupported" as const, confidence: 0.1 }];
  let i = 0;
  const gate = decideClaimGate({ claims: ["one", "two"], evidence: [], skipped: false, classify: () => verdicts[i++]! });
  assert.equal(gate.kind, "rejected");
});

test("an uncertain claim caps the row at LOW_CONFIDENCE; otherwise the lowest confidence wins", () => {
  const supported = decideClaimGate({
    claims: ["one"],
    evidence: [],
    skipped: false,
    classify: () => ({ label: "supported", confidence: 0.87 }),
  });
  assert.deepEqual(supported, { kind: "accepted", confidence: 0.87 });

  const uncertain = decideClaimGate({
    claims: ["one"],
    evidence: [],
    skipped: false,
    classify: () => ({ label: "uncertain", confidence: 0.99 }),
  });
  assert.deepEqual(uncertain, { kind: "accepted", confidence: 0.2 });

  let call = 0;
  const lowest = decideClaimGate({
    claims: ["one", "two"],
    evidence: [],
    skipped: false,
    classify: () => ({ label: "supported", confidence: call++ === 0 ? 0.6 : 0.85 }),
  });
  assert.deepEqual(lowest, { kind: "accepted", confidence: 0.6 });
});

// --- 3. exact restatement: only text equality short-circuits ----------------
test("only an exact restatement is a certain duplicate", () => {
  assert.equal(isExactRestatement("Acme runs weekdays.", "  Acme runs weekdays.  "), true);
  assert.equal(isExactRestatement("Acme runs weekdays.", "Acme runs weekdays, 9-5."), false, "a near copy is not certain");
  assert.equal(isExactRestatement("anything", null), false);
});

test("the dedup score keeps the scan-time row and the 0 cosine floor", () => {
  const lives = [
    semantic({ id: 1, content: "Acme support runs weekdays." }),
    semantic({ id: 2, content: "Zeta deploys weekly." }),
  ];
  const scored = scoreDedup({ summary: "Acme support runs weekdays.", embedding: null, lives });
  assert.equal(scored.best?.id, 1);
  assert.equal(scored.best?.content, "Acme support runs weekdays.", "the row as read, not re-read later");
  assert.equal(scored.sawCos, false);
  assert.equal(scored.embeddingAbsent, true);
  assert.equal(scored.contradiction, false);

  const negative = scoreDedup({
    summary: "Acme does not run support.",
    embedding: new Float32Array([-1, 0]),
    lives: [semantic({ id: 3, content: "Acme does not run support.", embedding: Buffer.from(new Float32Array([1, 0]).buffer) })],
  });
  assert.equal(negative.sawCos, true);
  assert.equal(negative.bestCos, 0, "a negative cosine keeps the historical 0 floor");
  assert.equal(negative.contradiction, false, "same negation on both sides contradicts nothing");
});

// --- 4. single evidence may only correct -----------------------------------
test("a lone material never adds: no row or no checker means skip", () => {
  const base = { singleEvidence: true, bestJac: 0, op: "add" as const };
  assert.deepEqual(
    decideRelationshipRoute({ ...base, hasLiveRow: false, hasChecker: true }),
    { kind: "skip-single-evidence", reason: "no-live-row" },
  );
  assert.deepEqual(
    decideRelationshipRoute({ ...base, hasLiveRow: true, hasChecker: false }),
    { kind: "skip-single-evidence", reason: "no-checker" },
  );
  assert.deepEqual(
    decideRelationshipRoute({ ...base, hasLiveRow: true, hasChecker: true }),
    { kind: "check" },
  );
});

test("a verdict authorises noop, update, or nothing", () => {
  assert.equal(decideCorrectionVerdict({ alreadyCurrent: true, sameFact: false, reliable: false }).kind, "noop");
  assert.equal(decideCorrectionVerdict({ relation: "same", sameFact: true, reliable: true }).kind, "noop");
  assert.equal(decideCorrectionVerdict({ relation: "correction", sameFact: true, reliable: true }).kind, "update");
  assert.equal(decideCorrectionVerdict({ relation: "correction", sameFact: false, reliable: true }).kind, "refused");
  assert.equal(decideCorrectionVerdict({ relation: "correction", sameFact: true, reliable: false }).kind, "refused");
  assert.equal(decideCorrectionVerdict({ relation: "different", sameFact: true, reliable: true }).kind, "refused");
  assert.equal(decideCorrectionVerdict({ sameFact: true, reliable: true }).kind, "refused", "a missing relation is a refusal, not a pass");
});

// --- 5. same-topic routing --------------------------------------------------
test("a same-topic candidate is judged; an unrelated one is not", () => {
  const common = { singleEvidence: false, hasLiveRow: true, hasChecker: true };
  assert.equal(decideRelationshipRoute({ ...common, bestJac: 0.5, op: "add" }).kind, "check");
  assert.equal(decideRelationshipRoute({ ...common, bestJac: 0.39, op: "add" }).kind, "none");
  assert.equal(decideRelationshipRoute({ ...common, bestJac: 0.1, op: "noop" }).kind, "check",
    "a high-cosine paraphrase is judged, not assumed away");
  assert.equal(decideRelationshipRoute({ ...common, hasLiveRow: false, bestJac: 0, op: "add" }).kind, "none");
  assert.equal(
    decideRelationshipRoute({ ...common, hasChecker: false, bestJac: 0.5, op: "add" }).kind,
    "refuse-without-checker",
  );
});

test("an update without an accepted verdict never writes", () => {
  assert.equal(decideOpAcceptance({ claimGateRejected: false, op: "add", hasAcceptedVerdict: false }).kind, "write");
  assert.equal(decideOpAcceptance({ claimGateRejected: true, op: "add", hasAcceptedVerdict: false }).kind, "gate-rejected");
  assert.equal(decideOpAcceptance({ claimGateRejected: true, op: "update", hasAcceptedVerdict: true }).kind, "write",
    "an accepted correction bypasses the generic negation heuristic");
  assert.equal(
    decideOpAcceptance({ claimGateRejected: false, op: "update", hasAcceptedVerdict: false }).kind,
    "refuse-update-without-verdict",
  );
});

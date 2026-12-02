// #778 (step 5): the consolidation pipeline — plan, one write transaction, then
// the collision resolution.
//
// Judgment calls already live in consolidate.ts as pure functions; this module
// owns the things that only make sense with a database and a report in hand.
//
// Design: write and conflict are ONE module on purpose. They share
// `writeUpdateRow`, the `readIds` / `replacedRowIds` sets and the dry-run
// exact-prediction contract; split apart, the retirement and summary-suspension
// rules grow a second copy and drift.
//
// Contracts that must not move:
//  - ONE main transaction for every planned write (dry-run rolls it back for an
//    exact prediction — the r87/atomcode-research rule this module inherited);
//  - no RETURNING inside a transaction that touches FTS5 content tables
//    (better-sqlite3 #654): inserts read lastInsertRowid instead;
//  - ONE short transaction per collision resolution, never the main one;
//  - `planBudgetStopped` is run-level: once the cap refuses a call, the
//    resolution phase must not spend again;
//  - `writes` runs in operator order, which is what makes dry-run an exact
//    prediction of apply.

import type Database from "better-sqlite3";
import { embedText } from "./embedding-arm.js";
import { suspendSummariesForCorrection, liveHeadOf } from "./summary-sources.js";
import type { AliasJudgeFn } from "./entity-alias.js";
import {
  CONSOLIDATION_CLUSTER_TOKEN_BUDGET,
  LOW_CONFIDENCE,
  THETA_DUP,
  canonicalEntityKeys,
  clusterMaterialsByEntity,
  clusterSalience,
  decideClaimGate,
  decideCorrectionVerdict,
  decideOp,
  decideOpAcceptance,
  decideRelationshipRoute,
  evidenceForCluster,
  gateCluster,
  isBudgetRejection,
  isExactRestatement,
  linkCrossScriptForConsolidation,
  loadEpisodeContent,
  normalizeConsolidateSummary,
  reportEvidence,
  scanConsolidationMaterials,
  scoreDedup,
  splitClaims,
  splitConsolidateSummary,
} from "./consolidate.js";
import type {
  ChainRow,
  ConsolidateEvidence,
  ConsolidateFinalCheckFn,
  ConsolidateFinalCheckVerdict,
  ConsolidateClassifyFn,
  ConsolidateOp,
  ConsolidateReport,
  ConsolidateRunOptions,
  ConsolidateScope,
  ConsolidateSummarizeFn,
  ConsolidateVerifyFn,
  ConsolidateVerifyVerdict,
  PendingCollision,
  SemanticRow,
} from "./consolidate.js";

/** The seams one run takes. The store calls them; the kernel says what they are. */
export interface ConsolidateRunDeps {
  summarize?: ConsolidateSummarizeFn;
  classify?: ConsolidateClassifyFn;
  verify?: ConsolidateVerifyFn;
  verifyFinal?: ConsolidateFinalCheckFn;
  // #277: cross-script entity judge. Proposals only — see entity-alias.ts.
  judgeEntityAlias?: AliasJudgeFn;
}

// D2/D4 main pipeline: signal-gated cluster scan -> summarize seam -> fidelity gate ->
// deterministic ops quadruple. dryRun runs the identical write path inside a rolled-back
// BEGIN IMMEDIATE transaction, so its counters are an exact prediction of apply
// *of the state it read* — a later concurrent write can still change what apply
// would do, and the report says so rather than promising the same result.
//
// #262 (D11): a write that finds its target replaced by a concurrent writer is
// withheld whole and re-read + re-judged at most once after the transaction
// (see resolveCollisions); a replacement closed by THIS run keeps the
// same-run conflict report it always had.
//
// Scope (D5/Q18): the scan reads only the resolved scope, and `opts.scope` is
// required. The archive mode is a value a caller writes out in full, never a
// default a forgotten argument can produce: both product entry points refuse to
// build it from a missing or malformed caller scope.
export async function consolidateMemoryRun(
  db: Database.Database,
  deps: ConsolidateRunDeps,
  opts: ConsolidateRunOptions,
): Promise<ConsolidateReport> {
  const settings = runSettings(opts);
  const { dryRun, scope } = settings;
  const report: ConsolidateReport = {
    dryRun, clustersScanned: 0, clustersTriggered: 0,
    materialsFed: [], quotes: [], quotesMissing: 0, quotesMalformed: 0,
    clusterTokenBudget: CONSOLIDATION_CLUSTER_TOKEN_BUDGET, clustersOverBudget: 0,
    duplicateMaterialSkipped: 0,
    llmUnavailable: 0,
    noConclusion: 0,
    gateRejected: 0, add: 0, noop: 0, update: 0, embeddingAbsent: 0,
    scope: {
      by: scope.by,
      sessionIds: [...scope.sessionIds],
      memoryIds: [...scope.memoryIds],
      sessionIdNotApplied: scope.sessionIdNotApplied,
      // The caller named these materials; counting them is what lets a reader
      // tell "asked for 5, read 3" from "asked for 0, read 0".
      requestedMaterials: scope.memoryIds.length,
      materialsRead: 0,
    },
    budgetRejected: 0,
    singleEvidenceSkipped: 0,
    supersededClusterSkipped: 0,
    verifyRejected: 0,
    verifyDetails: [],
    verifiedCorrections: [],
    correctionsIncomplete: 0,
    incompleteDetails: [],
    conflicts: 0,
    conflictDetails: [],
    resolvedCollisions: [],
    semanticIds: [],
    updates: [],
    summariesSuspended: 0,
    suspendedSummaries: [],
    crossScriptDeclared: 0,
    crossScriptProposed: 0,
    crossScriptUndetermined: 0,
    crossScriptNeedsMerge: [],
  };
  const run = createConsolidationRun({ db, deps, opts, report, settings });
  if (db.inTransaction) throw new Error("consolidateMemoryRun must not run inside an open transaction");
  await run.plan();
  run.commit();
  await run.resolveCollisions();
  return report;
}

/** The values one run derives from its options; derived once, handed in as one. */
interface ConsolidationRunSettings {
  dryRun: boolean;
  theta: number;
  scope: ConsolidateScope;
}

function runSettings(opts: ConsolidateRunOptions): ConsolidationRunSettings {
  return { dryRun: opts.dryRun === true, theta: opts.thetaDup ?? THETA_DUP, scope: opts.scope };
}

interface ConsolidationRun {
  /** Read, judge and collect the writes. Spends model calls; opens no transaction. */
  plan(): Promise<void>;
  /** The ONE write transaction. Dry-run runs it and rolls back for an exact prediction. */
  commit(): void;
  /** Re-read and re-judge each withheld write, at most once, after the commit. */
  resolveCollisions(): Promise<void>;
}

function createConsolidationRun(input: {
  db: Database.Database;
  deps: ConsolidateRunDeps;
  opts: ConsolidateRunOptions;
  report: ConsolidateReport;
  settings: ConsolidationRunSettings;
}): ConsolidationRun {
  const { db, deps, opts, report, settings } = input;
  const { dryRun, theta, scope } = settings;

  // The materials this run read, kept at run scope (#262): the collision
  // resolution reports `withinScope` for updates it writes after the main
  // transaction, and that verdict is about the whole run's read set.
  const readIds = new Set<number>();

  // #262 (D11): rows THIS run replaced inside its write transaction. A dead
  // target found in this set is the same-run fight `reportRunCollision` has
  // always described; anything else was closed by a concurrent writer and
  // goes to the post-commit resolution instead.
  const replacedRowIds = new Set<number>();
  // Cross-run collisions collected by the write closures. Resolution needs
  // model calls, and those must not run inside BEGIN IMMEDIATE: the budget
  // ledger reserves through the same connection and would deadlock on it.
  const collisions: PendingCollision[] = [];
  // Design: #262 — the plan loop's budget stop is a RUN-level state: the
  // resolution phase must not spend again after the cap already refused a
  // call (CodeRabbit #282). Declared here so both phases read one flag.
  let planBudgetStopped = false;

  // The live row's current source set, read inside the write transaction.
  // Returns null when the row is no longer live — the caller reports the
  // collision instead of writing to a closed row (#273 review). Only the id
  // is read, so both the planner's row and the resolution's chain head fit.
  //
  // Reading it here (rather than trusting the planner's snapshot) is what
  // keeps two clusters that touch ONE row from overwriting each other's
  // materials: each write sees what the previous write already merged in.
  const currentSources = (row: { id: number }): number[] | null => {
    const live = db
      .prepare("SELECT source_episode_ids FROM semantic_memories WHERE id = ? AND valid_until IS NULL")
      .get(row.id) as { source_episode_ids: string } | undefined;
    if (!live) return null;
    try { return JSON.parse(live.source_episode_ids) as number[]; } catch { return []; }
  };

  // Two clusters in one run planned against the same live row and both passed
  // their checks. The first write wins; the second is reported as an
  // unresolved conflict instead of silently forking or editing dead knowledge.
  const reportRunCollision = (row: SemanticRow, candidate: string, sources: ConsolidateEvidence[], quotes?: string): void => {
    report.verifyRejected++;
    report.verifyDetails.push({
      oldId: row.id, oldContent: row.content, candidate,
      ...(quotes ? { quotes } : {}),
      evidence: reportEvidence(sources),
      sameFact: true, reliable: true,
      relation: "unclear",
      reason: "this run already replaced the same knowledge row",
      followUp: "同一次整理里另一个簇已经替换了这行知识；请先查看那次替换的结果，再单独处理这次的新材料。",
    });
  };

  // Route a dead-row encounter in a write closure (#262): a same-run
  // replacement keeps the historical report; a cross-run replacement queues
  // the op for the resolution phase instead of reporting it with the
  // same-run wording (which mislabels a concurrent writer and silently
  // drops the later correction).
  const noteRowCollision = (
    row: SemanticRow,
    info: {
      candidate: string;
      evidence: ConsolidateEvidence[];
      quotes?: string;
      epsIds: number[];
      confidence?: number;
      salience?: number;
      cluster: number;
    },
  ): void => {
    if (replacedRowIds.has(row.id)) {
      reportRunCollision(row, info.candidate, info.evidence, info.quotes);
      return;
    }
    collisions.push({
      planned: row,
      candidate: info.candidate,
      // Full evidence on purpose: the resolution phase re-merges with it, and a
      // merge that only sees snippets cannot keep the facts in the page body.
      evidence: info.evidence,
      ...(info.quotes ? { quotes: info.quotes } : {}),
      epsIds: info.epsIds,
      ...(info.confidence !== undefined ? { confidence: info.confidence } : {}),
      ...(info.salience !== undefined ? { salience: info.salience } : {}),
      cluster: info.cluster,
    });
  };

  // Walk a supersede chain to its live head (#262). The walk itself lives in
  // summary-sources.ts: the rebuild must reach the same verdict for the same
  // chain, and two copies of the loop is how they would drift. Calm guard:
  // chains longer than the hop limit (or ending in a closed row with no
  // successor) mean the line has no current version left; the collision is then
  // reported unresolved instead of guessed at.
  const liveHead = (fromId: number): ChainRow | null => liveHeadOf(db, fromId);

  // The materials behind a knowledge row — snippets ARE the row's evidence
  // text; a conflict must hand the caller both sides' materials, not just
  // their urls (#262 / B2).
  const materialsOf = (row: { source_episode_ids: string }): ConsolidateEvidence[] => {
    let ids: number[];
    try { ids = JSON.parse(row.source_episode_ids) as number[]; } catch { return []; }
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const rows = db
      .prepare("SELECT title, snippet, url FROM retrieval_results WHERE id IN (" + ids.map(() => "?").join(", ") + ")")
      .all(...ids) as Array<{ title: string | null; snippet: string | null; url: string }>;
    return rows.map((r) => ({ title: r.title ?? "", snippet: r.snippet ?? "", url: r.url }));
  };

  // Design: #262 (D11) — an unresolved collision is reported with both sides
  // and the current live content. Never deletes, never picks a side by write
  // order.
  const pushConflict = (
    pending: PendingCollision,
    o: {
      current: ChainRow | null;
      reason: string;
      followUp: string;
      retries: number;
      verdict?: ConsolidateVerifyVerdict;
    },
  ): void => {
    report.conflicts++;
    report.conflictDetails.push({
      plannedTargetId: pending.planned.id,
      plannedContent: pending.planned.content,
      candidate: pending.candidate,
      ...(pending.quotes ? { quotes: pending.quotes } : {}),
      evidence: reportEvidence(pending.evidence),
      currentTargetId: o.current?.id ?? null,
      currentContent: o.current?.content ?? "(no live version left on this knowledge line)",
      currentEvidence: o.current ? materialsOf(o.current) : [],
      ...(o.verdict ? { sameFact: o.verdict.sameFact, reliable: o.verdict.reliable } : {}),
      ...(o.verdict?.relation ? { relation: o.verdict.relation } : {}),
      reason: o.verdict?.reason ? o.reason + " — " + o.verdict.reason : o.reason,
      followUp: o.followUp,
      retries: o.retries,
    });
  };

  // Design: #262 — one short write transaction per resolution step. The fn
  // returns null when the target moved again — nothing was written to the
  // dead row, so committing the empty transaction is safe and the caller
  // reports the conflict with the freshly re-read head.
  const resolutionTxn = <T>(fn: () => T | null): T | null => {
    if (db.inTransaction) throw new Error("collision resolution must not run inside an open transaction");
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
  };

  // Design: #262 — the physical UPDATE write lives in one place, shared by
  // the plan-phase closure and the post-collision re-merge. Two copies of
  // the same SQL in one function is exactly how one path drifts from the
  // other (a retire rule fixed here would silently miss there).
  // `retireIds` are the target's own still-live sources — the materials of
  // the replaced row; the row's whole history stays untouched.
  const writeUpdateRow = (
    targetId: number,
    content: string,
    buffer: Buffer | null,
    opts: { sources: number[]; retireIds: number[]; salience: number; confidence: number },
  ): { newId: number; retiredNow: number[] } => {
    const info = db
      .prepare("INSERT INTO semantic_memories (content, source_episode_ids, salience, confidence, embedding) VALUES (?, ?, ?, ?, ?)")
      .run(content, JSON.stringify(opts.sources), opts.salience, opts.confidence, buffer);
    const newId = Number(info.lastInsertRowid);
    report.semanticIds.push(newId);
    db.prepare("UPDATE semantic_memories SET valid_until = datetime('now'), superseded_by = ? WHERE id = ?").run(newId, targetId);
    // #273 review: only the materials this statement actually re-pointed.
    // `retireIds` holds every source the target row ever had, including ones
    // an earlier correction already retired to an older successor; reporting
    // all of them would claim this run superseded materials it never touched.
    let retiredNow: number[] = [];
    if (opts.retireIds.length > 0) {
      const upd = db.prepare(
        "UPDATE retrieval_results SET superseded_by = ? WHERE id IN (" + opts.retireIds.map(() => "?").join(", ") + ") AND superseded_by IS NULL",
      ).run(newId, ...opts.retireIds);
      if (Number(upd.changes) > 0) {
        retiredNow = (db
          .prepare("SELECT id FROM retrieval_results WHERE id IN (" + opts.retireIds.map(() => "?").join(", ") + ") AND superseded_by = ?")
          .all(...opts.retireIds, newId) as Array<{ id: number }>).map((r) => r.id);
      }
    }
    // #263 (D9): summaries built on what this correction replaced must stop
    // being injected. It lives here, in the ONE function that both the plan
    // phase and the post-collision re-merge call, and inside the transaction
    // that closed the old row — so no window exists where the new version is
    // current and an old summary still injects the replaced fact.
    //
    // Putting it in the caller instead would leave the re-merge path uncovered:
    // that path writes through this function and never runs the caller's
    // suspension code.
    //
    // The dependency is exact ids only: the closed knowledge row and the
    // materials this statement actually retired. A summary that read neither is
    // left alone — "same session" and "similar wording" are not dependencies.
    const { suspended: suspendedNow } = suspendSummariesForCorrection(
      db,
      [
        { kind: "knowledge" as const, id: targetId },
        ...retiredNow.map((id) => ({ kind: "material" as const, id })),
      ],
      {
        kind: "knowledge",
        id: targetId,
        reason: "knowledge " + targetId + " was replaced by knowledge " + newId,
      },
    );
    for (const s of suspendedNow) {
      report.summariesSuspended++;
      report.suspendedSummaries.push({ sessionId: s.sessionId, anchorId: s.anchorId, triggerKnowledgeId: targetId });
    }
    return { newId, retiredNow };
  };

  // plan phase (scan + LLM summarize + classify + dedup) runs WITHOUT the
  // write lock; only the collected ops run inside BEGIN IMMEDIATE. Same op order and counters,
  // so the dry-run exact-prediction contract is unchanged (Bacon P2).
  const writes: Array<() => void> = [];
  // One cluster can hit the merge fallback more than once (the main UPDATE path,
  // then a collision re-merge). Keep one quote entry per cluster: the primary
  // summarizer's quotes win, and a later fallback must not duplicate. Declared
  // outside `plan` because the collision resolution phase records a re-merge's
  // quotes too.
  const quotedClusters = new Set<number>();
  const recordQuotes = (cluster: number, quotes: string | null | undefined): void => {
    if (!quotes || quotedClusters.has(cluster)) return;
    quotedClusters.add(cluster);
    report.quotes.push({ cluster, quotes });
  };

  // One "same fact, nothing written" touch: merge this cluster's materials into
  // the live row's source set and count the noop. The exact-restatement path,
  // the verified-noop path and the collision resolution's duplicate verdict all
  // go through here, so a rule added later (an access event, say) cannot land in
  // one and miss the others.
  const touchRow = (row: { id: number }, current: number[], ids: number[]): void => {
    const merged = Array.from(new Set([...current, ...ids])).sort((a, b) => a - b);
    db.prepare("UPDATE semantic_memories SET access_count = access_count + 1, last_accessed = datetime('now'), source_episode_ids = ? WHERE id = ?")
      .run(JSON.stringify(merged), row.id);
    report.noop++;
  };

  const plan = async (): Promise<void> => {
    const rows = scanConsolidationMaterials(db, scope);
    report.scope.materialsRead = rows.length;
    // "In scope" means "this run read it", not "it belongs to the cluster being
    // processed": dedup compares against every live knowledge row, so a matched
    // row may have been built from materials of another entity that this run
    // also read. Using the whole read set is what makes the scope verdict
    // honest in both directions.
    for (const r of rows) readIds.add(r.id);

    // #277: relate the names these materials write in different scripts BEFORE
    // clustering, so a mapping the material states takes effect inside this same
    // run — a Chinese page and an English page about one company then land in
    // one cluster and can be corrected as one fact.
    //
    // Writes are skipped under --dry-run: the run promises "nothing saved", and
    // an alias is a saved change like any other.
    if (!dryRun) {
      const cs = await linkCrossScriptForConsolidation(db, rows, deps.judgeEntityAlias);
      report.crossScriptDeclared = cs.declared;
      report.crossScriptProposed = cs.proposed;
      report.crossScriptUndetermined = cs.undetermined;
      report.crossScriptNeedsMerge = cs.needsMerge;
    }

    // #277: group by the object; the alias write above already ran, outside
    // the transaction, so the mapping a page stated applies to this same run.
    const byEntity = clusterMaterialsByEntity(rows, canonicalEntityKeys(db, rows));

    const nowMs = Date.now();
    let processed = 0;
    // 1-based order of clusters that actually reached the summarize seam. The
    // feed and quote reports use it so a per-material line can be matched to
    // the prompt it travelled in.
    let clusterOrdinal = 0;

    // D6: one place builds the refusal the caller gets back, so the
    // single-evidence and batch paths cannot drift in shape. What is missing is
    // named (the relation verdict), never guessed: the old knowledge, the
    // candidate, its sources, the check's verdict and reason travel together.
    const refuseCorrection = (
      row: SemanticRow,
      candidate: string,
      evidence: ConsolidateEvidence[],
      verdict: ConsolidateVerifyVerdict | undefined,
      quotes?: string,
    ): void => {
      report.verifyRejected++;
      const relation = verdict?.relation;
      const followUp = relation === "different"
        ? "与旧结论可能不是同一对象/事项/范围/时间，不能当成纠正；旧结论保留，请补查对应关系后再试。"
        : relation === "unclear"
          ? "新资料与旧结论是否同一事实无法确定；旧结论保留，请补查后再试。"
          : "新资料未被判定为同一事实且足够可靠；旧结论保留，请补查更可靠的来源后再试。";
      report.verifyDetails.push({
        oldId: row.id,
        oldContent: row.content,
        candidate,
        ...(quotes ? { quotes } : {}),
        evidence: reportEvidence(evidence),
        sameFact: verdict?.sameFact ?? false,
        reliable: verdict?.reliable ?? false,
        ...(relation ? { relation } : {}),
        ...(verdict?.reason ? { reason: verdict.reason } : {}),
        followUp,
      });
    };

    for (const [, eps] of byEntity) {
      if (planBudgetStopped) break;
      if (opts.limit && processed >= opts.limit) break;
      report.clustersScanned++;
      // #778: the gate is one pure decision (gateCluster); the counters stay
      // here because they describe this run, not the judgment.
      const gate = gateCluster(eps, {
        nowMs,
        allowSingleEvidence: opts.allowSingleEvidence === true,
      });
      if (gate.kind === "superseded") { report.supersededClusterSkipped++; continue; }
      report.duplicateMaterialSkipped += gate.duplicateSkipped;
      if (gate.kind !== "trigger") continue;
      report.clustersTriggered++;
      processed++;
      const { liveEps, singleEvidence, salience, epsIds } = gate;

      // Summarize seam (fail-open): absent seam or null result -> skip cluster entirely.
      // A budget refusal is different from a summary fault: the caller's cap was
      // reached, so the run stops spending and reports it instead of looping
      // through the remaining clusters only to be refused again.
      if (!deps.summarize) { report.llmUnavailable++; continue; }
      // Bodies are read here, not at scan time: only a cluster that passed the
      // gates and is about to call the model needs them, and only for the rows
      // dedupe kept. Everything before this decides without the body.
      loadEpisodeContent(db, liveEps.filter((r) => r.hasBody === true));
      const evidence = evidenceForCluster(db, liveEps);
      let summarized: ReturnType<typeof normalizeConsolidateSummary>;
      try {
        summarized = normalizeConsolidateSummary(await deps.summarize(evidence));
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          planBudgetStopped = true;
          break;
        }
        throw e;
      }
      if (!summarized.text || summarized.text.trim().length === 0) { report.llmUnavailable++; continue; }
      const shaped = splitConsolidateSummary(summarized.text);
      const summary: string = shaped.conclusion;
      const quotes: string | null = shaped.quotes;
      clusterOrdinal++;
      if (shaped.quotesMissing) report.quotesMissing++;
      if (shaped.quotesMalformed) report.quotesMalformed++;
      recordQuotes(clusterOrdinal, quotes);
      if (summarized.materials.length > 0) {
        for (const m of summarized.materials) {
          report.materialsFed.push({
            ...m,
            cluster: clusterOrdinal,
            overBudget: m.overBudget || summarized.overBudget,
            cacheHit: m.cacheHit || summarized.cacheHit,
          });
        }
      }
      if (summarized.overBudget) report.clustersOverBudget++;
      // A reply that states no conclusion has nothing to persist. That is not a
      // model fault: count it separately, so llmUnavailable keeps meaning "the
      // model was not called or did not work".
      if (shaped.conclusionMissing) { report.noConclusion++; continue; }

      // D4 fidelity gate (kernel classifyClaim shape, injected). Row verdict = worst claim:
      // any unsupported -> reject the whole consolidation; any uncertain -> LOW_CONFIDENCE row.
      //
      // D7: for a verifier-backed single-evidence correction the gate is
      // circular — the candidate states the correction and the same evidence
      // carries the negation that describes the change, which the claim-level
      // contradiction rule reads as counter-evidence. The correction check
      // (same fact + reliable) is the gate for that path. Its confidence is not
      // invented: with the claim gate skipped the row keeps LOW_CONFIDENCE and
      // the check's verdict + reason are recorded in verifiedCorrections.
      const verifierBackedSingle = singleEvidence && deps.verify !== undefined;
      const claimGate = decideClaimGate({
        claims: splitClaims(summary),
        // No classifier is the signal that this gate does not run: configured
        // absent, or a verifier-backed single correction (the check gates it).
        classify: verifierBackedSingle ? undefined : deps.classify,
        evidence,
      });
      const claimGateRejected = claimGate.kind === "rejected";
      const confidence = claimGate.kind === "rejected" ? LOW_CONFIDENCE : claimGate.confidence;

      // Embedding seam (fail-open): NULL embedding still inserts; dedup falls back to jaccard
      // (: that fallback now decides noop via THETA_JAC — see decideOp).
      const emb = await embedText(summary, "passage");
      const embBuf = emb ? Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength) : null;

      const lives = db
        .prepare("SELECT id, content, source_episode_ids, embedding FROM semantic_memories WHERE valid_until IS NULL")
        .all() as SemanticRow[];
      // #778: which live row this relates to, and how strongly — one pure
      // scoring pass. `best` stays the scan-time row (see scoreDedup).
      const score = scoreDedup({ summary, embedding: emb, lives });
      if (score.embeddingAbsent) report.embeddingAbsent++;
      const { best, bestCos, bestJac, sawCos, contradiction } = score;

      // #778: only an exact restatement short-circuits (see isExactRestatement).
      // `epsIds` comes from the gate: it is every live material before URL
      // dedupe, so a later replacement retires the versions dedupe folded away.
      const exactRestatement = isExactRestatement(summary, best?.content ?? null);
      if (exactRestatement) {
        // A summarizer may echo old knowledge even when the current material
        // does not support it. Never attach rejected evidence to a live row.
        if (claimGateRejected) { report.gateRejected++; continue; }
        const row = best!;
        writes.push(() => {
          // Liveness + current sources recheck: see `currentSources`. A
          // correction planned earlier in this run may already have closed this
          // row, and writing to it would land the materials on dead knowledge
          // while reporting a successful noop (#273 review).
          const current = currentSources(row);
          // #262: a same-run closure routes to reportRunCollision; a cross-run
          // one queues for the resolution phase with this op's plan context.
          if (!current) { noteRowCollision(row, { candidate: summary, evidence, quotes: quotes ?? undefined, epsIds, cluster: clusterOrdinal }); return; }
          // #273 review: the materials that produced this restatement must join
          // the row's source set. Otherwise a later correction only retires the
          // OLD sources, and these stay live with the stale text still in them —
          // so the fact this noop confirmed could come back after a correction.
          touchRow(row, current, epsIds);
        });
        continue;
      }

      // D6/D7: every automatic replacement passes the same correction-relationship
      // check, so the single-evidence path and the batch path cannot drift apart.
      // A budget refusal is thrown back to the caller's loop, which stops the run.
      //
      // Design: the verdict is returned, not recorded here. `verifiedCorrections`
      // means "this correction landed", so it is filled only after the merge and
      // the final-content check both pass; recording it at check time made a
      // withheld correction read as verified on the CLI.
      type CorrectionCheck =
        | { kind: "noop" }
        | { kind: "refused" }
        | { kind: "update"; verdict: ConsolidateVerifyVerdict };
      const runCorrectionCheck = async (row: SemanticRow): Promise<CorrectionCheck> => {
        const verdict = await deps.verify!({
          oldContent: row.content,
          summary: summary,
          // The judge reads the selected quotes when there are any. With none,
          // the seam supplies one line per material: passing an empty string
          // used to make every such correction an automatic refusal.
          quotes: quotes ?? undefined,
          evidence,
        });
        const decision = decideCorrectionVerdict(verdict);
        if (decision.kind === "noop") return { kind: "noop" };
        if (decision.kind === "refused") {
          refuseCorrection(row, summary, evidence, verdict, quotes ?? undefined);
          return { kind: "refused" };
        }
        return { kind: "update", verdict };
      };

      // #261 note: the all-superseded case was already handled above, before the
      // trigger counters and the summarize call. The cluster reaching this point
      // has at least one live material.

      let op: ConsolidateOp = best ? decideOp(sawCos ? bestCos : null, bestJac, contradiction, theta) : "add";
      let acceptedVerdict: ConsolidateVerifyVerdict | undefined;
      // #778: which relationship this is, as one decision. The check itself
      // stays here because it is an async seam; the rule about WHEN to ask it
      // lives in decideRelationshipRoute.
      const route = decideRelationshipRoute({
        singleEvidence,
        hasLiveRow: best !== null,
        hasChecker: deps.verify !== undefined,
        bestJac,
        op,
      });
      if (route.kind === "skip-single-evidence") { report.singleEvidenceSkipped++; continue; }
      if (route.kind === "refuse-without-checker") {
        refuseCorrection(best!, summary, evidence, undefined, quotes ?? undefined);
        continue;
      }
      if (route.kind === "check") {
        let checked: CorrectionCheck;
        try {
          checked = await runCorrectionCheck(best!);
        } catch (e) {
          if (isBudgetRejection(e)) { report.budgetRejected++; planBudgetStopped = true; break; }
          throw e;
        }
        if (checked.kind === "refused") continue;
        op = checked.kind;
        if (checked.kind === "update") acceptedVerdict = checked.verdict;
      }

      // An accepted correction may bypass the generic negation heuristic.
      // Unsupported additions must still fail the original fidelity gate.
      const acceptance = decideOpAcceptance({
        claimGateRejected,
        op,
        hasAcceptedVerdict: acceptedVerdict !== undefined,
      });
      if (acceptance.kind === "gate-rejected") { report.gateRejected++; continue; }
      if (acceptance.kind === "refuse-update-without-verdict") {
        if (best) refuseCorrection(best, summary, evidence, undefined, quotes ?? undefined);
        else report.gateRejected++;
        continue;
      }
      const insert = (): void => {
        const src = Array.from(new Set(epsIds)).sort((a, b) => a - b);
        const info = db
          .prepare("INSERT INTO semantic_memories (content, source_episode_ids, salience, confidence, embedding) VALUES (?, ?, ?, ?, ?)")
          .run(summary, JSON.stringify(src), salience, confidence, embBuf);
        report.semanticIds.push(Number(info.lastInsertRowid));
      };

      if (op === "noop") {
        // D4 NOOP: touch only; the row is a stable anchor for idempotent reruns.
        //
        // `noop` reaches here from two places and both mean "same fact, nothing
        // to write": an exact restatement (decided above, by text equality) or
        // a checker verdict of `alreadyCurrent` / `relation: "same"` — the
        // latter is a paraphrase, so text equality would miss it. Gating on
        // `exactRestatement` alone let a verified same-fact candidate fall
        // through to `insert()` and become a second copy (#273 review).
        const row = best!;
        writes.push(() => {
          // Liveness recheck (#273 review): a correction cluster that was
          // planned earlier can close this row before this write runs. Touching
          // it then would land the materials on a closed row and report `noop`
          // success, leaving the successor without those sources and the facts
          // still recallable. Report the conflict instead of writing.
          //
          // The source set is read HERE for the same reason: the planner's copy
          // is a snapshot, so two clusters touching one row would each write a
          // set missing the other's materials — and a later correction would
          // never retire the lost ones (#273 review).
          const current = currentSources(row);
          // #262: same-run replacement keeps this run's conflict report; a
          // cross-run replacement goes to the resolution phase.
          if (!current) { noteRowCollision(row, { candidate: summary, evidence, quotes: quotes ?? undefined, epsIds, cluster: clusterOrdinal, confidence, salience }); return; }
          // #273 review: the materials that produced this restatement must join
          // the row's source set. Otherwise a later correction only retires the
          // OLD sources, and these stay live with the stale text still in them —
          // so the fact this noop confirmed could come back after a correction.
          touchRow(row, current, epsIds);
        });
      } else if (op === "update" && best) {
        // D8: the replacement must carry the old knowledge's uncorrected facts.
        // Regenerate the text with the current knowledge in the evidence, then
        // run the D7 final-content check. A failed or empty merge withholds the
        // replacement entirely — falling back to the candidate summary would
        // silently drop every old fact the correction did not touch.
        const row = best;
        const currentKnowledge: ConsolidateEvidence = {
          title: "CURRENT KNOWLEDGE",
          snippet: row.content,
          url: "knowledge://semantic/" + row.id,
          // Never a budget competitor: the merge must see the facts it has to keep.
          pinned: true,
        };
        const mergeEvidence = [...evidence, currentKnowledge];
        let merged: ReturnType<typeof normalizeConsolidateSummary> | null = null;
        let mergeFailed = false;
        let mergeError: unknown;
        try {
          merged = normalizeConsolidateSummary(await deps.summarize(mergeEvidence));
        } catch (e) {
          if (isBudgetRejection(e)) { report.budgetRejected++; planBudgetStopped = true; break; }
          mergeFailed = true;
          mergeError = e;
        }
        const mergedShape = merged && !mergeFailed ? splitConsolidateSummary(merged.text) : null;
        if (mergeFailed || !mergedShape || !mergedShape.conclusion.trim()) {
          report.correctionsIncomplete++;
          report.incompleteDetails.push({
            oldId: row.id, oldContent: row.content, candidate: summary,
            ...(quotes ? { quotes } : {}),
            evidence: reportEvidence(evidence),
            stage: mergeFailed ? "merge-failed" : "merge-empty",
            ...(mergeFailed ? { reason: mergeError instanceof Error ? mergeError.message : String(mergeError) } : {}),
          });
          continue;
        }
        const finalSummary = mergedShape.conclusion.trim();
        // the final-content judge sees the same verbatim quotes as the
        // relationship judge; the merge call's own quotes are a fallback for a
        // model that only quoted during the merge.
        const finalQuotes = quotes ?? mergedShape.quotes ?? undefined;
        recordQuotes(clusterOrdinal, mergedShape.quotes);
        const mergedEmb = await embedText(finalSummary, "passage");
        const finalEmbBuf = mergedEmb ? Buffer.from(mergedEmb.buffer, mergedEmb.byteOffset, mergedEmb.byteLength) : null;
        // D7 second check: the final content's basis and fact retention.
        // Passing the correction-relationship check never skips this one.
        if (deps.verifyFinal) {
          let verdict: ConsolidateFinalCheckVerdict;
          try {
            verdict = await deps.verifyFinal({
              oldContent: row.content,
              finalContent: finalSummary,
              quotes: finalQuotes,
              evidence,
              // The bare candidate, not the merged text: the checker has to say
              // whether the ACCEPTED correction is what got written.
              correctedContent: summary,
            });
          } catch (e) {
            if (isBudgetRejection(e)) { report.budgetRejected++; planBudgetStopped = true; break; }
            throw e;
          }
          // All four criteria gate the write. `corrected` closes the hole where
          // the merge keeps the old facts but drops the very change that was
          // accepted; `noExtras` closes the hole where a lone material smuggles
          // a new long-term fact in through the merge (#273 review). An
          // undefined field means the checker did not answer that question,
          // which is a refusal, not a pass.
          if (!verdict.supported || !verdict.preserved || verdict.corrected !== true || verdict.noExtras !== true) {
            report.correctionsIncomplete++;
            report.incompleteDetails.push({
              oldId: row.id, oldContent: row.content, candidate: summary,
              ...(quotes ? { quotes } : {}),
              evidence: reportEvidence(evidence),
              stage: "final-check",
              ...(verdict.reason ? { reason: verdict.reason } : {}),
            });
            continue;
          }
        } else {
          // No final-content seam: the replacement is withheld. The claim gate
          // below (when present) only rejects unsupported statements; it cannot
          // tell whether an uncorrected fact survived, and a wrong "yes" here
          // drops exactly the facts D8 says must stay. So "no checker" means
          // "no replacement", reported as incomplete rather than written.
          report.correctionsIncomplete++;
          report.incompleteDetails.push({
            oldId: row.id, oldContent: row.content, candidate: summary,
            ...(quotes ? { quotes } : {}),
            evidence: reportEvidence(evidence),
            stage: "final-check",
            reason: "no final-content checker was supplied, so fact retention could not be verified",
          });
          continue;
        }
        writes.push(() => {
          // D4/D8 UPDATE: write the merged row with the union of sources,
          // soft-close the old row with an explicit successor, and mark the
          // closed row's materials superseded by the new knowledge (the rows
          // stay for provenance; they leave current-fact recall).
          //
          // The closed row may have been built from materials outside the scope.
          // That is allowed (shared knowledge is correctable by reliable new
          // material), but the report must show it instead of leaving a caller to
          // assume only the selected materials moved.
          //
          // Same-run collision guard (#273 review): two clusters in ONE run can
          // plan against the same live row (both read it before any write ran),
          // and both plans can pass their checks. Closing it twice would leave
          // two live successors for one old row. The first write wins; a later
          // cluster targeting the same row is reported as an unresolved
          // compatibility conflict instead of silently forking the knowledge.
          // Design: #262 (D11) — a CONCURRENT writer closing this row is a
          // different situation from the same-run fight above: that op is
          // withheld whole (its merged text is not reused) and queued for a
          // re-read + one re-judge after the commit.
          //
          // The source set is read in the transaction, not from the planner's
          // snapshot: a noop on the same row may already have merged its own
          // materials into it, and writing the snapshot would drop them — those
          // materials would then never be retired by a later correction (#273
          // review). `currentSources` also carries the liveness check.
          const prev = currentSources(row);
          if (!prev) {
            noteRowCollision(row, { candidate: summary, evidence, quotes: quotes ?? undefined, epsIds, cluster: clusterOrdinal, confidence, salience });
            return;
          }
          const { newId, retiredNow } = writeUpdateRow(row.id, finalSummary, finalEmbBuf, {
            sources: Array.from(new Set([...epsIds, ...prev])).sort((a, b) => a - b),
            retireIds: prev,
            salience,
            confidence,
          });
          // #262: this row is now THIS run's replacement, so a later closure in
          // the same transaction reads it as the same-run fight it is, never as
          // a concurrent writer.
          replacedRowIds.add(row.id);
          // The correction actually landed: this is where "verified" becomes true.
          if (acceptedVerdict) {
            report.verifiedCorrections.push({
              oldId: row.id, oldContent: row.content, candidate: summary,
              ...(quotes ? { quotes } : {}),
              evidence: reportEvidence(evidence),
              sameFact: acceptedVerdict.sameFact, reliable: acceptedVerdict.reliable,
              ...(acceptedVerdict.relation ? { relation: acceptedVerdict.relation } : {}),
              ...(acceptedVerdict.reason ? { reason: acceptedVerdict.reason } : {}),
            });
          }
          // #263 (D9): the suspension happens inside writeUpdateRow, so the
          // post-collision re-merge path is covered by the same rule without a
          // second copy of the logic here.
          const outside = prev.filter((id) => !readIds.has(id));
          report.updates.push({
            oldId: row.id, newId,
            withinScope: outside.length === 0,
            outsideScopeMaterialIds: outside,
            supersededEpisodeIds: retiredNow,
          });
          report.update++;
        });
      } else {
        writes.push(() => {
          insert();
          report.add++;
        });
      }
    }
  };

  // Design: #262 (D11) — concurrent-collision resolution runs AFTER the main
  // transaction (model calls must not sit inside BEGIN IMMEDIATE: the budget
  // ledger reserves through the same connection and would deadlock), and each
  // withheld op gets AT MOST ONE re-read + re-judge:
  //  - re-judge says the latest version already carries the correction -> no
  //    new version; this run's materials join the live row's sources
  //    ("duplicate").
  //  - re-judge still accepts the correction -> ONE re-merge against the
  //    latest content — never the first attempt's final summary, which was
  //    built for the dead target — then the same final-content check, then a
  //    write whose target must STILL be the row that was re-judged. If it
  //    moved again the collision is reported unresolved; no third judgment.
  //  - re-judge refuses -> unresolved conflict: both sides' materials, the
  //    current live content and the reason go back to the caller. Nothing is
  //    deleted and neither side is picked by write order.
  // dryRun spends no model call here: the ROLLBACK already happened, so the
  // collision is reported as a preview fact only.
  const resolveCollisions = async (): Promise<void> => {
    if (collisions.length === 0) return;
    const verify = deps.verify;
    const summarize = deps.summarize;
    const verifyFinal = deps.verifyFinal;
    // Design: #262 — the plan phase's budget stop carries over: once the cap
    // refused a call, the resolution must not spend again (CodeRabbit #282).
    let resolutionStopped = planBudgetStopped;
    // Design: #262 — one incomplete shape for every way the resolution can
    // stop short: a budget refusal (stage rejudge-budget), a model fault
    // (rejudge-failed), or a withheld final check (final-check). The landed
    // work and spend of the main transaction keep their own report fields.
    const pushIncompleteRejudge = (
      row: { id: number; content: string },
      pending: PendingCollision,
      stage: "rejudge-budget" | "rejudge-failed" | "final-check",
      reason: string,
    ): void => {
      report.correctionsIncomplete++;
      report.incompleteDetails.push({
        oldId: row.id,
        oldContent: row.content,
        candidate: pending.candidate,
        ...(pending.quotes ? { quotes: pending.quotes } : {}),
        evidence: reportEvidence(pending.evidence),
        stage,
        reason,
      });
    };
    for (const pending of collisions) {
      // Design: #262 — the budget refused a resolution call earlier in this
      // phase, so what is left stays unresolved BY NAME: counted as
      // incomplete, never silently dropped.
      if (resolutionStopped) {
        pushIncompleteRejudge(pending.planned, pending, "rejudge-budget", "this run's budget was already exhausted before this collision could be re-judged");
        continue;
      }
      const head = liveHead(pending.planned.id);
      if (!head) {
        pushConflict(pending, {
          current: null, retries: 0,
          reason: "the knowledge this correction planned to replace no longer has a live version",
          followUp: "这条知识链现在没有生效版本；材料已保留，请先弄清当前该以哪条为准，再重新发起更正。",
        });
        continue;
      }
      if (dryRun) {
        pushConflict(pending, {
          current: head, retries: 0,
          reason: "dry-run preview: a concurrent write replaced the planned target while this preview ran",
          followUp: "这是 dry-run 预览；真实运行会重读当前版本并最多重新判断一次，预览不保证之后仍得到同样结果。",
        });
        continue;
      }
      if (!verify || !summarize) {
        pushConflict(pending, {
          current: head, retries: 0,
          reason: "no correction checker (or summarizer) was supplied, so the collision could not be re-judged",
          followUp: "缺少判定或摘要检查器，无法重判这次并发冲突；材料已保留，请配置检查器后重试。",
        });
        continue;
      }
      // The ONE re-judge, against the live head's content (D11: at most one).
      let verdict: ConsolidateVerifyVerdict;
      try {
        verdict = await verify({
          oldContent: head.content,
          summary: pending.candidate,
          // Same rule as the plan-time check: quotes when there are any, and
          // a per-material fallback inside the seam when there are none.
          quotes: pending.quotes ?? undefined,
          evidence: pending.evidence,
        });
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          resolutionStopped = true;
          pushIncompleteRejudge(head, pending, "rejudge-budget", "the re-judge model call was refused by this run's budget");
          continue;
        }
        // Design: #262 — a model fault here must not hide the work the main
        // transaction already committed. It is reported as an incomplete
        // correction (the collision stays unresolved by name), not thrown:
        // a thrown error would take the landed updates and spent calls down
        // with it.
        pushIncompleteRejudge(head, pending, "rejudge-failed",
          "the re-judge model call failed: " + (e instanceof Error ? e.message : String(e)));
        continue;
      }
      if (verdict.alreadyCurrent === true || verdict.relation === "same") {
        // 关键事实已经相同：不新建版本，本方材料并入当前行来源集。
        const wrote = resolutionTxn((): boolean | null => {
          const current = currentSources(head);
          if (!current) return null;
          touchRow(head, current, pending.epsIds);
          report.resolvedCollisions.push({
            plannedTargetId: pending.planned.id,
            targetId: head.id,
            targetContent: head.content,
            resolution: "duplicate",
            sameFact: verdict.sameFact,
            reliable: verdict.reliable,
            ...(verdict.relation ? { relation: verdict.relation } : {}),
            ...(verdict.reason ? { reason: verdict.reason } : {}),
            retries: 1,
          });
          return true;
        });
        if (wrote === null) {
          pushConflict(pending, {
            current: liveHead(pending.planned.id), verdict, retries: 1,
            reason: "the current version was replaced again while the collision was being resolved; no third judgment runs",
            followUp: "重读后的版本在落地前又被别的会话更新，本次到此为止；请查看当前生效内容后重新决定。",
          });
        }
        continue;
      }
      if (verdict.relation !== "correction" || !verdict.sameFact || !verdict.reliable) {
        // B2 (Q21): the re-judge refused against the CURRENT version. The
        // first accepted plan is now a collision the caller must see in full.
        //
        // CodeRabbit #282: `head` was read BEFORE the re-judge call, and a
        // concurrent writer can replace it during that wait. The conflict
        // names the version that is live when the report is built; when it
        // moved, the reason says so instead of presenting a closed row as
        // "current".
        const relation = verdict.relation;
        const reportedHead = liveHead(pending.planned.id) ?? head;
        const movedNote = reportedHead.id === head.id
          ? ""
          : " (the live version was replaced again while the re-judge ran; the current content shown is the newest version)";
        pushConflict(pending, {
          current: reportedHead, verdict, retries: 1,
          reason: (relation === "different"
            ? "the re-judge found the new material is not about the same object, matter, scope or time as the current version"
            : relation === "unclear"
              ? "the re-judge could not reconcile this correction with the current version: conflicting claims, no basis to prefer either side"
              : "the re-judge did not accept this correction against the current version") + movedNote,
          followUp: relation === "different"
            ? "并发冲突：本次更正与当前生效结论可能不是同一对象/事项/范围/时间；两边材料都在上面，请补查对应关系后再试。"
            : relation === "unclear"
              ? "并发冲突：两边各执一词、判不出哪边更可靠；两边材料与差异都在上面，请先查证再决定，先写入的一方不代表更正确。"
              : "并发冲突没有通过针对当前生效结论的判定；两边材料都在上面，请补查更可靠的来源后再试。",
        });
        continue;
      }
      // D11: the re-judge still accepts the correction — regenerate the merge
      // against the LATEST content. The first attempt's final summary was
      // built for the dead version and is never reused.
      const mergeEvidence: ConsolidateEvidence[] = [
        ...pending.evidence,
        { title: "CURRENT KNOWLEDGE", snippet: head.content, url: "knowledge://semantic/" + head.id, pinned: true },
      ];
      let merged: ReturnType<typeof normalizeConsolidateSummary> | null = null;
      let mergeFailed = false;
      let mergeError: unknown;
      try {
        merged = normalizeConsolidateSummary(await summarize(mergeEvidence));
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          resolutionStopped = true;
          pushIncompleteRejudge(head, pending, "rejudge-budget", "the re-merge model call was refused by this run's budget");
          continue;
        }
        mergeFailed = true;
        mergeError = e;
      }
      const mergedShape = merged && !mergeFailed ? splitConsolidateSummary(merged.text) : null;
      if (mergeFailed || !mergedShape || !mergedShape.conclusion.trim()) {
        // 不提交替换；材料保留，明确报未完成（与计划阶段同一口径）。
        report.correctionsIncomplete++;
        report.incompleteDetails.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          stage: mergeFailed ? "merge-failed" : "merge-empty",
          ...(mergeFailed ? { reason: mergeError instanceof Error ? mergeError.message : String(mergeError) } : {}),
        });
        continue;
      }
      const finalSummary = mergedShape.conclusion.trim();
      const finalQuotes = pending.quotes ?? mergedShape.quotes ?? undefined;
      // The re-merge's quotes belong to the cluster the plan phase counted; the
      // primary summarizer's quotes win if it already supplied any.
      recordQuotes(pending.cluster, finalQuotes);
      const mergedEmb = await embedText(finalSummary, "passage");
      const finalEmbBuf = mergedEmb ? Buffer.from(mergedEmb.buffer, mergedEmb.byteOffset, mergedEmb.byteLength) : null;
      // Design: #262 — insert parameters: update-kind pendings carry the
      // cluster's plan-time values. A noop-kind pending that the re-judge
      // turns into an accepted correction gets the same fallback the plan
      // would use for a one-material cluster: LOW_CONFIDENCE and
      // clusterSalience(1) — an accepted correction never silently gets
      // better numbers than its evidence supports.
      const insertConfidence = pending.confidence ?? LOW_CONFIDENCE;
      const insertSalience = pending.salience ?? clusterSalience(1);
      if (!verifyFinal) {
        // Same rule as plan time: no final-content checker means no
        // replacement. Withheld, reported, materials kept.
        report.correctionsIncomplete++;
        report.incompleteDetails.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          stage: "final-check",
          reason: "no final-content checker was supplied, so fact retention could not be verified",
        });
        continue;
      }
      let finalVerdict: ConsolidateFinalCheckVerdict;
      try {
        finalVerdict = await verifyFinal({
          oldContent: head.content,
          finalContent: finalSummary,
          quotes: finalQuotes,
          evidence: pending.evidence,
          // The bare candidate, not the merged text: the checker has to say
          // whether the ACCEPTED correction is what got written.
          correctedContent: pending.candidate,
        });
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          resolutionStopped = true;
          pushIncompleteRejudge(head, pending, "rejudge-budget", "the final-content re-check model call was refused by this run's budget");
          continue;
        }
        // Design: #262 — same rule as the re-judge: a model fault after the
        // main transaction committed becomes a named incomplete correction,
        // never a throw that takes the landed work and spend down with it.
        pushIncompleteRejudge(head, pending, "final-check",
          "the final-content re-check call failed: " + (e instanceof Error ? e.message : String(e)));
        continue;
      }
      if (!finalVerdict.supported || !finalVerdict.preserved || finalVerdict.corrected !== true || finalVerdict.noExtras !== true) {
        // Failed final check on the re-merge: no replacement, incomplete.
        report.correctionsIncomplete++;
        report.incompleteDetails.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          stage: "final-check",
          ...(finalVerdict.reason ? { reason: finalVerdict.reason } : {}),
        });
        continue;
      }
      // Second submit: the target must STILL be the row that was re-judged.
      // If it moved again the collision is unresolved and NO third re-judge
      // runs — the ticket's hard limit.
      const wrote = resolutionTxn((): number | null => {
        const prev = currentSources(head);
        if (!prev) return null;
        const { newId, retiredNow } = writeUpdateRow(head.id, finalSummary, finalEmbBuf, {
          sources: Array.from(new Set([...pending.epsIds, ...prev])).sort((a, b) => a - b),
          retireIds: prev,
          salience: insertSalience,
          confidence: insertConfidence,
        });
        // The re-merged correction actually landed — "verified" starts here.
        report.verifiedCorrections.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          sameFact: verdict.sameFact, reliable: verdict.reliable,
          ...(verdict.relation ? { relation: verdict.relation } : {}),
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        const outside = prev.filter((id) => !readIds.has(id));
        report.updates.push({
          oldId: head.id, newId,
          withinScope: outside.length === 0,
          outsideScopeMaterialIds: outside,
          supersededEpisodeIds: retiredNow,
        });
        report.update++;
        report.resolvedCollisions.push({
          plannedTargetId: pending.planned.id,
          targetId: head.id,
          targetContent: head.content,
          resolution: "re-merged",
          newId,
          sameFact: verdict.sameFact,
          reliable: verdict.reliable,
          ...(verdict.relation ? { relation: verdict.relation } : {}),
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          retries: 1,
        });
        return newId;
      });
      if (wrote === null) {
        pushConflict(pending, {
          current: liveHead(pending.planned.id), verdict, retries: 1,
          reason: "the current version was replaced again before the re-judged correction could commit; no third judgment runs",
          followUp: "重判后的版本在提交前又被别的会话更新，不做第三次重判；请查看当前生效内容后重新决定。",
        });
      }
    }
  };

  const commit = (): void => {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const w of writes) w();
      db.exec(dryRun ? "ROLLBACK" : "COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
  };

  return { plan, commit, resolveCollisions };
}

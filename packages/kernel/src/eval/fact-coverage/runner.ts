// Runs the "whole page vs 500-char snippet" fact evaluation (#614).
//
// One arm seeds a temporary library with the snippet-only rows a search provider
// would leave behind; the other seeds the same pages with their whole body. Both
// arms then run the product's own consolidation (store scan -> kernel planner ->
// summary -> fidelity gate -> write) and the same judge asks, fact by fact,
// whether the resulting knowledge states it.
//
// What the numbers mean:
// - coverage: facts the knowledge paragraph states / facts in the set.
// - missRate: 1 - coverage. Facts beyond the snippet window are the part the old
//   feed could never reach; they are reported separately so a rise in coverage
//   cannot come from the head of the page alone.
// - cost: provider-reported tokens and dollars when the endpoint reports them,
//   otherwise tokens plus an operator-supplied rate. Never a made-up price.
import { mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  splitConsolidateSummary,
  SqliteSessionStore,
  type ConsolidateReport,
  type ConsolidateSummarizeFn,
} from "@anysearch-cli/store";
import {
  createConsolidationSeams,
  MISSING_CONSOLIDATION_COST,
  MISSING_CONSOLIDATION_USAGE,
  type ConsolidationCostBasis,
  type ConsolidationUsage,
} from "../../consolidation";
import { createLlmSession, type LlmEndpointKind } from "../../llm-init";
import {
  FACT_COVERAGE_ITEMS,
  FACT_COVERAGE_SNIPPET_CHARS,
  factInsideSnippetWindow,
  snippetOf,
  type FactCoverageItem,
} from "./fixtures";

export const FACT_COVERAGE_SCHEMA = "anysearch/fact-coverage@2";

/** Fixed judge instruction. Recorded by hash in every report. */
export const FACT_JUDGE_RUBRIC = [
  "You are a strict fact-recall judge.",
  "You get one fact and one knowledge note written by a summarizer.",
  "Answer with a single character: 1 if the note states that fact (a paraphrase that keeps the meaning counts),",
  "0 if the note leaves it out, states the opposite, or is too vague to tell.",
  "Do not give 1 just because the note is about the same topic.",
].join("\n");

function factJudgeRubricHash(): string {
  return createHash("sha1").update(FACT_JUDGE_RUBRIC).digest("hex").slice(0, 12);
}

export type FactCoverageArm = "snippet" | "content";

export interface FactJudgeResult {
  score: 0 | 1;
  raw: string;
  error?: string;
}

export type FactJudge = (fact: string, knowledge: string) => Promise<FactJudgeResult>;

export interface FactCoverageLlm {
  provider: string;
  model: string;
  baseUrl?: string;
  api?: LlmEndpointKind;
  apiKey?: string;
}

export interface FactCoverageOptions {
  /** Which endpoint writes the knowledge. The judge is a separate call. */
  llm: FactCoverageLlm;
  judge: FactJudge;
  /** Model behind `judge`, recorded so a report names what judged it. */
  judgeModel?: string;
  items?: readonly FactCoverageItem[];
  snippetChars?: number;
  /** USD per million input/output tokens, used only when the endpoint reports no price. */
  usdPerMTokIn?: number;
  usdPerMTokOut?: number;
  /** Keep the temporary library so a surprising run can be inspected. */
  keepDb?: boolean;
  /** One line per arm and per item, for the operator watching a long run. */
  onProgress?: (line: string) => void;
}

export interface FactCoverageFactResult {
  text: string;
  /** The fact's quote lies inside the snippet-only arm's view of its page. */
  inSnippetWindow: boolean;
  covered: boolean;
  /** The judge's raw reply, kept so an odd verdict can be re-read. */
  judgeRaw: string;
  judgeError?: string;
}

export interface FactCoverageItemResult {
  id: string;
  topic: string;
  /** The live knowledge rows this item's materials produced, joined for the judge. */
  knowledge: string;
  knowledgeRows: number;
  /**
   * The run stored a knowledge row for this item. False covers every way nothing
   * reached the library — fidelity gate refused the cluster, the summary carried no
   * conclusion, or the quotes block was missing; `judgedFrom` says which.
   */
  stored: boolean;
  /** What the judge read: the stored row, the summary the gate refused, or nothing. */
  judgedFrom: "knowledge" | "summary" | "none";
  facts: FactCoverageFactResult[];
  covered: number;
  total: number;
}

/** Every basis `costOf` can return: the store's own, plus the two the operator rates add. */
type CostBasis = ConsolidationCostBasis | "operator-rate" | "operator-rate-partial";

/** What a run was billed, and how honestly that figure is known. */
export interface FactCoverageCost {
  usd: number | null;
  basis: CostBasis;
}

/**
 * The store's usage counters with the dollar figure made honest: a run that could
 * not price itself carries `null`, not the store's untouched 0. The basis is the
 * report's own, so `costUsd` and `costBasis` always describe the same money.
 */
export type FactCoverageUsage = Omit<ConsolidationUsage, "costUsd" | "costBasis"> & {
  costUsd: number | null;
  costBasis: CostBasis;
};

export interface FactCoverageArmResult {
  arm: FactCoverageArm;
  items: FactCoverageItemResult[];
  factsTotal: number;
  factsCovered: number;
  coverage: number;
  missRate: number;
  /** Facts the snippet-only arm could see at all, and how many of those landed. */
  inWindow: { total: number; covered: number };
  /** Facts past the snippet window: the depth the whole-page feed buys. */
  beyondWindow: { total: number; covered: number };
  /** Characters in the rows the store actually kept; a gate-refused item adds none. */
  storedKnowledgeChars: number;
  /** Characters the judge read, refused summaries included — the cost side of the comparison. */
  judgedChars: number;
  /** Items whose knowledge row was actually written (the rest were gate-refused). */
  itemsStored: number;
  /**
   * Coverage of the knowledge base alone: a gate-refused item counts as zero
   * here, so the headline cannot borrow what only a refused summary said.
   */
  storedCoverage: number;
  /** Judge calls that failed outright; a run with any of these has no answer. */
  judgeErrors: number;
  /** Prompt-side tokens the provider reported, cached reads and writes included. */
  promptTokens: number;
  /** The store's usage block; `costUsd` is null whenever no price is known, never a fake 0. */
  usage: FactCoverageUsage;
  cost: FactCoverageCost;
  /** The store's own counters, so a zero coverage can be explained, not guessed. */
  run: {
    clustersScanned: number;
    clustersTriggered: number;
    llmUnavailable: number;
    gateRejected: number;
    noConclusion: number;
    quotesMissing: number;
    /** A `<quotes>` block that came back unreadable; counts apart from quotesMissing. */
    quotesMalformed: number;
    clustersOverBudget: number;
    add: number;
    update: number;
    noop: number;
  };
}

export interface FactCoverageReport {
  schema: typeof FACT_COVERAGE_SCHEMA;
  generatedAt: string;
  llm: { provider: string; model: string; endpoint: string };
  judgeModel: string;
  judgeRubricHash: string;
  snippetChars: number;
  /** The rates behind every dollar figure, so a reader can redo the arithmetic. */
  rates: { usdPerMTokIn: number | null; usdPerMTokOut: number | null };
  /** How many items ran. The arms carry their own `items` array, so the count needs its own name. */
  itemCount: number;
  factsTotal: number;
  arms: { snippet: FactCoverageArmResult; content: FactCoverageArmResult };
  /** Whole-page minus snippet-only, the answer the ticket asks for. */
  delta: {
    factsCovered: number;
    coverage: number;
    beyondWindowCovered: number;
    promptTokens: number;
    outputTokens: number;
    usd: number | null;
    /** Extra input tokens spent per extra fact remembered; null when nothing improved. */
    tokensPerExtraFact: number | null;
    /** Whole-run token delta (prompt + output) across the two arms. */
    tokenDelta: number;
    totalTokensPerExtraFact: number | null;
    usdPerExtraFact: number | null;
  };
}

/**
 * What the report calls each arm, in one place so the tables, progress lines and
 * conclusion cannot drift — including the window size, so `--snippet-chars 800`
 * is not summarised as "500 字片段".
 */
export function armLabel(arm: FactCoverageArm, snippetChars: number): string {
  return arm === "snippet" ? snippetChars + " 字片段" : "整页";
}

function ratio(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole;
}

/** Everything the provider counted on the prompt side, cache included. */
export function promptTokensOf(usage: ConsolidationUsage): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/**
 * Six decimals, applied to every basis: the arms, their usage blocks and the delta
 * carry one figure, and a store's float accumulation carries the same tail.
 */
function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/** Tokens plus a dollar figure that never pretends to know a price it was not given. */
export function costOf(
  usage: ConsolidationUsage,
  usdIn: number | undefined,
  usdOut: number | undefined,
): FactCoverageCost {
  // A bill someone else already paid outranks a gap: the provider's own figure, or
  // the mix of its figure and the catalogue rate. Reading those first keeps real
  // money when only some calls went unpriced. An estimate does not qualify — for a
  // run with calls that reported nothing it would understate the bill.
  if (usage.costBasis === "provider-reported" || usage.costBasis === "mixed") {
    return { usd: round6(usage.costUsd), basis: usage.costBasis };
  }
  // A run with no calls never ran, and a call that came back without a usage block
  // reports zero tokens for work that did happen. Neither has a bill to rate, so
  // neither is priced from one; "$0.0000, priced" would be a lie in both cases.
  if (usage.calls === 0) return { usd: null, basis: "not-called" };
  if (usage.missing.includes(MISSING_CONSOLIDATION_USAGE)) return { usd: null, basis: "unknown" };
  if (usage.costBasis === "price-estimate") return { usd: round6(usage.costUsd), basis: usage.costBasis };
  if (usdIn !== undefined || usdOut !== undefined) {
    // Price the whole prompt, cache reads and writes included: they are prompt
    // tokens the provider counted. Cache reads are usually billed below fresh
    // input, so one --usd-in for all of them is an upper bound, never a made-up
    // saving. A missing rate is not a zero: the figure is then partial and says so.
    const usd = round6((promptTokensOf(usage) * (usdIn ?? 0) + usage.outputTokens * (usdOut ?? 0)) / 1_000_000);
    const partial = usdIn === undefined || usdOut === undefined;
    return { usd, basis: partial ? "operator-rate-partial" : "operator-rate" };
  }
  return { usd: null, basis: "unknown" };
}

/**
 * The store's counters as the report publishes them. A price and a "price unknown"
 * gap must not describe the same block: whichever is true, the other goes. The basis
 * comes straight from `costOf`, so `not-called` and `unknown` keep their own names.
 */
export function paidUsage(usage: ConsolidationUsage, cost: FactCoverageCost): FactCoverageUsage {
  const priced = cost.usd !== null;
  // A store price can be short — a reported bill plus an estimate, or an estimate
  // that never covered a call which came back without one — and `missing` already
  // names that gap. So the label is the test, not the basis: it stays while the
  // money is short, and the note says so.
  const complete = priced && !usage.missing.includes(MISSING_CONSOLIDATION_COST);
  return {
    ...usage,
    costUsd: priced ? cost.usd : null,
    costBasis: cost.basis,
    missing: complete ? usage.missing.filter((m) => m !== MISSING_CONSOLIDATION_COST) : usage.missing,
  };
}

/**
 * Which endpoint produced the numbers, without naming it: the repo is public and
 * an operator's private gateway host is not part of the result.
 */
function endpointLabel(llm: FactCoverageLlm): string {
  return llm.baseUrl ? "custom" : "provider-default";
}

interface SeededArm {
  store: SqliteSessionStore;
  /** retrieval_results.id -> item id, so a knowledge row can be traced back. */
  itemByMaterialId: Map<number, string>;
  dir: string;
}

async function seedArm(
  arm: FactCoverageArm,
  items: readonly FactCoverageItem[],
  snippetChars: number,
): Promise<SeededArm> {
  const dir = mkdtempSync(join(tmpdir(), "ans-fact-eval-"));
  const store = new SqliteSessionStore(join(dir, "fact-coverage.db"));
  const itemByMaterialId = new Map<number, string>();
  try {
    const session = await store.createSession("research");
    for (const item of items) {
      for (const material of item.materials) {
        if (arm === "content") {
          const saved = await store.savePage(session.id, {
            url: material.url,
            title: material.title,
            content: material.content,
            entity: item.id,
            source: "eval",
          });
          if (saved.id === null) {
            throw new Error("savePage wrote no row for " + material.url + " (" + saved.action + ")");
          }
          itemByMaterialId.set(saved.id, item.id);
        } else {
          const ids = await store.saveResultsWithIds(session.id, [
            {
              url: material.url,
              title: material.title,
              snippet: snippetOf(material.content, snippetChars),
              source: "eval",
              entity: item.id,
            },
          ]);
          const id = ids[0];
          if (typeof id !== "number") {
            throw new Error("saveResultsWithIds wrote no row for " + material.url);
          }
          itemByMaterialId.set(id, item.id);
        }
      }
    }
    return { store, itemByMaterialId, dir };
  } catch (e) {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The live knowledge text this item's materials produced, in row order. */
function knowledgeForItem(store: SqliteSessionStore, materialIds: Set<number>): {
  knowledge: string;
  rows: number;
} {
  const rows = store.dbQuery<{ content: string; source_episode_ids: string | null }>(
    "SELECT content, source_episode_ids FROM semantic_memories WHERE valid_until IS NULL ORDER BY id",
  );
  const kept: string[] = [];
  for (const row of rows) {
    let sources: unknown;
    try {
      sources = JSON.parse(row.source_episode_ids ?? "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(sources)) continue;
    const belongs = sources.some((s) => typeof s === "number" && materialIds.has(s));
    if (belongs) kept.push(row.content);
  }
  return { knowledge: kept.join("\n\n"), rows: kept.length };
}

/** What the judge actually read: the stored row, the summary the gate refused, or nothing. */
function judgedFromOf(stored: boolean, refused: string): FactCoverageItemResult["judgedFrom"] {
  if (stored) return "knowledge";
  return refused.length > 0 ? "summary" : "none";
}

function summarizeRun(report: ConsolidateReport): FactCoverageArmResult["run"] {
  return {
    clustersScanned: report.clustersScanned,
    clustersTriggered: report.clustersTriggered,
    llmUnavailable: report.llmUnavailable,
    gateRejected: report.gateRejected,
    noConclusion: report.noConclusion,
    quotesMissing: report.quotesMissing,
    quotesMalformed: report.quotesMalformed,
    clustersOverBudget: report.clustersOverBudget,
    add: report.add,
    update: report.update,
    noop: report.noop,
  };
}

async function runArm(
  arm: FactCoverageArm,
  opts: FactCoverageOptions,
  items: readonly FactCoverageItem[],
  snippetChars: number,
): Promise<FactCoverageArmResult> {
  const progress = opts.onProgress ?? (() => {});
  const seeded = await seedArm(arm, items, snippetChars);
  try {
    const session = await createLlmSession({
      provider: opts.llm.provider,
      model: opts.llm.model,
      ...(opts.llm.baseUrl ? { baseUrl: opts.llm.baseUrl } : {}),
      ...(opts.llm.api ? { api: opts.llm.api } : {}),
      ...(opts.llm.apiKey ? { apiKey: opts.llm.apiKey } : {}),
    });
    // Design: raise the reply ceiling to 32k for this evaluation — a custom
    // endpoint gets pi-ai's 8192-token default, and a reasoning model can spend
    // all of it thinking and return no text at all. The ceiling costs nothing
    // when it is not used, and the product's own default stays untouched.
    const seams = createConsolidationSeams({
      model: { ...session.model, maxTokens: 32_768 },
      streamFn: session.streamFn,
      apiKey: session.apiKey,
    });
    progress("[" + armLabel(arm, snippetChars) + "] seeded " + seeded.itemByMaterialId.size + " materials, consolidating");
    // Keep the conclusion of every summary the model produced. The fidelity gate
    // can refuse a cluster after the model already answered (one claim it cannot
    // tie to a snippet rejects the whole cluster), and that refusal says nothing
    // about what the feed let the model read. Judging the refused summary keeps
    // the comparison about the feed; the stored-row count reports the gate
    // separately instead of hiding inside the coverage number.
    const produced = new Map<string, string>();
    const summarize: ConsolidateSummarizeFn = async (evidence) => {
      const result = await seams.summarize(evidence);
      const text = typeof result === "string" ? result : result?.text ?? "";
      const conclusion = splitConsolidateSummary(text).conclusion.trim();
      if (conclusion.length > 0) {
        const owners = new Set<string>();
        for (const e of evidence) {
          const owner = typeof e.materialId === "number" ? seeded.itemByMaterialId.get(e.materialId) : undefined;
          if (owner) owners.add(owner);
        }
        if (owners.size === 1) produced.set([...owners][0]!, conclusion);
      }
      return result;
    };
    const run = await seeded.store.consolidateMemory(
      {},
      {
        summarize,
        classify: seams.classify,
        verify: seams.verify,
        verifyFinal: seams.verifyFinal,
        judgeEntityAlias: seams.judgeEntityAlias,
      },
    );
    const cost = costOf(seams.usage, opts.usdPerMTokIn, opts.usdPerMTokOut);

    const itemResults: FactCoverageItemResult[] = [];
    let factsTotal = 0;
    let factsCovered = 0;
    let inWindowTotal = 0;
    let inWindowCovered = 0;
    let beyondWindowTotal = 0;
    let beyondWindowCovered = 0;
    let storedKnowledgeChars = 0;
    let judgedChars = 0;
    let storedFactsCovered = 0;
    let judgeErrors = 0;

    for (const item of items) {
      const materialIds = new Set<number>();
      for (const [id, itemId] of seeded.itemByMaterialId) {
        if (itemId === item.id) materialIds.add(id);
      }
      const { knowledge, rows } = knowledgeForItem(seeded.store, materialIds);
      storedKnowledgeChars += knowledge.length;
      const stored = knowledge.trim().length > 0;
      const refused = stored ? "" : produced.get(item.id) ?? "";
      const judged = stored ? knowledge : refused;
      judgedChars += judged.length;
      const facts: FactCoverageFactResult[] = [];
      let covered = 0;
      for (const fact of item.facts) {
        const inWindow = factInsideSnippetWindow(item, fact, snippetChars);
        const verdict = judged.trim().length === 0
          ? { score: 0 as const, raw: stored ? "(no knowledge written)" : "(no summary produced)" }
          : await opts.judge(fact.text, judged);
        if (verdict.score === 1) covered++;
        if (verdict.error) judgeErrors++;
        if (inWindow) {
          inWindowTotal++;
          if (verdict.score === 1) inWindowCovered++;
        } else {
          beyondWindowTotal++;
          if (verdict.score === 1) beyondWindowCovered++;
        }
        facts.push({
          text: fact.text,
          inSnippetWindow: inWindow,
          covered: verdict.score === 1,
          judgeRaw: verdict.raw,
          ...(verdict.error ? { judgeError: verdict.error } : {}),
        });
      }
      factsTotal += facts.length;
      factsCovered += covered;
      if (stored) storedFactsCovered += covered;
      itemResults.push({
        id: item.id,
        topic: item.topic,
        knowledge: judged,
        knowledgeRows: rows,
        stored,
        judgedFrom: judgedFromOf(stored, refused),
        facts,
        covered,
        total: facts.length,
      });
      progress(
        "[" + armLabel(arm, snippetChars) + "] " + item.id + ": " + covered + "/" + facts.length +
        " facts, " + rows + " knowledge row(s)" + (stored ? "" : ", gate refused — judged the summary") +
        ", " + judged.length + " chars",
      );
    }

    return {
      arm,
      items: itemResults,
      factsTotal,
      factsCovered,
      coverage: ratio(factsCovered, factsTotal),
      missRate: 1 - ratio(factsCovered, factsTotal),
      inWindow: { total: inWindowTotal, covered: inWindowCovered },
      beyondWindow: { total: beyondWindowTotal, covered: beyondWindowCovered },
      storedKnowledgeChars,
      judgedChars,
      itemsStored: itemResults.filter((i) => i.stored).length,
      storedCoverage: ratio(storedFactsCovered, factsTotal),
      judgeErrors,
      promptTokens: promptTokensOf(seams.usage),
      usage: paidUsage(seams.usage, cost),
      cost,
      run: summarizeRun(run),
    };
  } finally {
    seeded.store.close();
    if (!opts.keepDb) rmSync(seeded.dir, { recursive: true, force: true });
    else progress("[" + armLabel(arm, snippetChars) + "] kept the library at " + seeded.dir);
  }
}

/** Run both arms over the same items and return the comparison. */
export async function runFactCoverage(opts: FactCoverageOptions): Promise<FactCoverageReport> {
  const items = opts.items ?? FACT_COVERAGE_ITEMS;
  const snippetChars = opts.snippetChars ?? FACT_COVERAGE_SNIPPET_CHARS;
  if (items.length === 0) throw new Error("fact coverage: no items to run");
  for (const item of items) {
    if (item.facts.length === 0) throw new Error("fact coverage: item " + item.id + " has no facts");
  }

  const snippet = await runArm("snippet", opts, items, snippetChars);
  const content = await runArm("content", opts, items, snippetChars);

  const snippetUsd = snippet.cost.usd;
  const contentUsd = content.cost.usd;
  // A delta only means something when both arms were priced the same way.
  const usdComparable = snippet.cost.basis === content.cost.basis && snippetUsd !== null && contentUsd !== null;
  const extraFacts = content.factsCovered - snippet.factsCovered;
  const extraTokens = content.promptTokens - snippet.promptTokens;
  const outDelta = content.usage.outputTokens - snippet.usage.outputTokens;
  const tokenDelta = extraTokens + outDelta;
  const extraUsd = usdComparable ? Math.round((contentUsd - snippetUsd) * 1e6) / 1e6 : null;

  return {
    schema: FACT_COVERAGE_SCHEMA,
    generatedAt: new Date().toISOString(),
    llm: { provider: opts.llm.provider, model: opts.llm.model, endpoint: endpointLabel(opts.llm) },
    judgeModel: opts.judgeModel ?? opts.llm.model,
    judgeRubricHash: factJudgeRubricHash(),
    snippetChars,
    rates: { usdPerMTokIn: opts.usdPerMTokIn ?? null, usdPerMTokOut: opts.usdPerMTokOut ?? null },
    itemCount: items.length,
    factsTotal: snippet.factsTotal,
    arms: { snippet, content },
    delta: {
      factsCovered: extraFacts,
      coverage: content.coverage - snippet.coverage,
      beyondWindowCovered: content.beyondWindow.covered - snippet.beyondWindow.covered,
      promptTokens: extraTokens,
      outputTokens: outDelta,
      usd: extraUsd,
      tokensPerExtraFact: extraFacts > 0 ? Math.round(extraTokens / extraFacts) : null,
      tokenDelta,
      totalTokensPerExtraFact: extraFacts > 0 ? Math.round(tokenDelta / extraFacts) : null,
      usdPerExtraFact: extraFacts > 0 && extraUsd !== null ? Math.round((extraUsd / extraFacts) * 1e6) / 1e6 : null,
    },
  };
}

/**
 * What the dollar figure on one arm does not cover. Keyed by basis so a new basis
 * cannot ship without a note, and `mixed` splits by which half is short.
 */
export function costNoteOf(cost: FactCoverageCost, missing: readonly string[]): string {
  if (cost.usd === null) return COST_NOTES[cost.basis];
  if (missing.includes(MISSING_CONSOLIDATION_USAGE)) return "（有调用没回用量，钱偏少）";
  if (missing.includes(MISSING_CONSOLIDATION_COST)) return "（有调用没报价，钱偏少）";
  return COST_NOTES[cost.basis];
}

const COST_NOTES: Record<CostBasis, string> = {
  "provider-reported": "",
  "operator-rate": "（按你给的单价估）",
  "operator-rate-partial": "（只给了输入或输出一边的价，另一边按 0 算，偏少）",
  "mixed": "（供应商报的和按价目表估的混在一起）",
  "price-estimate": "（按模型价目表估）",
  "unknown": "",
  "not-called": "",
};

/** The operator-facing summary: the comparison tables, then the delta in one sentence. */
export function formatFactCoverageReport(report: FactCoverageReport): string {
  const pct = (x: number): string => (x * 100).toFixed(1) + "%";
  const usd = (x: number | null): string => (x === null ? "未知" : "$" + x.toFixed(4));
  const costNote = (cost: FactCoverageCost, missing: readonly string[]): string =>
    costNoteOf(cost, missing);
  const lines: string[] = [];
  lines.push("# 事实覆盖率评测：整页 vs " + report.snippetChars + " 字片段");
  lines.push("");
  lines.push("- 生成时间：" + report.generatedAt);
  lines.push("- 摘要模型：" + report.llm.provider + "/" + report.llm.model + " @ " + report.llm.endpoint);
  lines.push("- 判官模型：" + (report.judgeModel || "(同摘要模型)") + "，判据 " + report.judgeRubricHash);
  if (report.rates.usdPerMTokIn !== null || report.rates.usdPerMTokOut !== null) {
    lines.push(
      "- 单价：" + (report.rates.usdPerMTokIn ?? "未给") + " / " + (report.rates.usdPerMTokOut ?? "未给") +
      " 美元每百万 token（输入/输出）",
    );
  }
  lines.push("- 条目 " + report.itemCount + "，事实 " + report.factsTotal + " 条");
  lines.push("");
  lines.push("| 喂法 | 覆盖 | 漏检 | 片段窗口内 | 窗口外 | 存进库的条目 | 输入 token（含缓存） | 输出 token | 成本 |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const arm of [report.arms.snippet, report.arms.content]) {
    lines.push(
      "| " + armLabel(arm.arm, report.snippetChars) +
      " | " + arm.factsCovered + "/" + arm.factsTotal + " (" + pct(arm.coverage) + ")" +
      " | " + pct(arm.missRate) +
      " | " + arm.inWindow.covered + "/" + arm.inWindow.total +
      " | " + arm.beyondWindow.covered + "/" + arm.beyondWindow.total +
      " | " + arm.itemsStored + "/" + arm.items.length +
      " | " + arm.promptTokens +
      " | " + arm.usage.outputTokens +
      " | " + usd(arm.cost.usd) + costNote(arm.cost, arm.usage.missing) +
      " |",
    );
  }
  lines.push("");
  lines.push("## 每条明细");
  lines.push("");
  lines.push("| 条目 | 片段 | 整页 | 被判字数（片段/整页） |");
  lines.push("|---|---|---|---|");
  for (let i = 0; i < report.arms.snippet.items.length; i++) {
    const s = report.arms.snippet.items[i]!;
    const c = report.arms.content.items[i]!;
    const mark = (r: FactCoverageItemResult): string => {
      if (r.judgedFrom === "summary") return r.covered + "/" + r.total + "（保真闸拒了，按摘要判）";
      if (r.judgedFrom === "none") return r.covered + "/" + r.total + "（没有产出）";
      return r.covered + "/" + r.total;
    };
    lines.push(
      "| " + s.id + " | " + mark(s) + " | " + mark(c) +
      " | " + s.knowledge.length + " / " + c.knowledge.length + " |",
    );
  }
  lines.push("");
  lines.push("## 每臂的整理结果");
  lines.push("");
  lines.push("| 喂法 | 扫到簇 | 触发 | 新增 | 更新 | 闸拒 | 没结论 | 缺引文 | 引文坏 | 没调成模型 |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const arm of [report.arms.snippet, report.arms.content]) {
    lines.push(
      "| " + armLabel(arm.arm, report.snippetChars) +
      " | " + arm.run.clustersScanned +
      " | " + arm.run.clustersTriggered +
      " | " + arm.run.add +
      " | " + arm.run.update +
      " | " + arm.run.gateRejected +
      " | " + arm.run.noConclusion +
      " | " + arm.run.quotesMissing +
      " | " + arm.run.quotesMalformed +
      " | " + arm.run.llmUnavailable +
      " |",
    );
  }
  lines.push("");
  lines.push("## 结论");
  lines.push("");
  const d = report.delta;
  lines.push(
    "整页比「" + armLabel("snippet", report.snippetChars) + "」多覆盖 " + d.factsCovered + " 条事实（覆盖率多 " + (d.coverage * 100).toFixed(1) + " 个百分点），" +
    "片段窗口外多覆盖 " + d.beyondWindowCovered + " 条；" +
    "多花的 token 是 " + d.promptTokens + " 输入 + " + d.outputTokens + " 输出" +
    (d.totalTokensPerExtraFact === null
      ? ""
      : "，平均多记一条事实多花 " + d.totalTokensPerExtraFact + " 总 token（其中输入 " + d.tokensPerExtraFact + "）") +
    (d.usdPerExtraFact === null ? "" : "，多记一条约 " + usd(d.usdPerExtraFact)) +
    "。",
  );
  lines.push("");
  lines.push(
    "落库口径（保真闸拒掉的条目算 0）：片段 " + report.arms.snippet.storedCoverage.toFixed(3) +
    "，整页 " + report.arms.content.storedCoverage.toFixed(3) +
    "。上面的覆盖数是「模型读到的摘要说到了几条」，这一行才是「知识库里真留下几条」。",
  );
  const refused = [...report.arms.snippet.items, ...report.arms.content.items]
    .filter((i) => i.judgedFrom === "summary")
    .map((i) => i.id);
  if (refused.length > 0) {
    lines.push("");
    lines.push(
      "注意：" + [...new Set(refused)].join("、") + " 的整理被保真闸整簇拒了（有一句结论在片段里找不到依据），" +
      "这些条目判的是模型当时写出来的摘要，不是库里存下的知识。",
    );
  }
  const judgeErrors = report.arms.snippet.judgeErrors + report.arms.content.judgeErrors;
  if (judgeErrors > 0) {
    lines.push("");
    lines.push("注意：有 " + judgeErrors + " 次判官调用失败（按 0 记），这次结果不可用。");
  }
  return lines.join("\n") + "\n";
}

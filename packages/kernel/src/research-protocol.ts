// Research mode protocol: the quota the model is told to reach, derived from
// the run's configured search caps and the page budget.
// Design: keep this a zero-import leaf that receives the supply numbers from
// the caller — importing SEARCH_SATURATION_DEFAULTS from pi-runtime would form
// an ESM cycle, and importing FETCH_LIMITS from fetch-admission would drag the
// retriever/store dependencies into this leaf.

/** Demand side: what a full research pass asks of the model before supply caps. */
export const RESEARCH_QUOTA = Object.freeze({
  searches: 6,
  angles: 3,
  reads: 4,
});

/** Supply side: the run's actual caps, passed in by the kernel runtime. */
export interface ResearchSupply {
  maxSearches: number;
  maxNoNewStreak: number;
  maxPages: number;
  maxUrlsPerCall: number;
}

/** The narrowed quota the protocol text prints. */
export interface ResearchQuota {
  searches: number;
  angles: number;
  pagesPerAngle: number;
  reads: number;
  worstPages: number;
  maxSearches: number;
  maxNoNewStreak: number;
  maxPages: number;
  maxUrlsPerCall: number;
}

/**
 * Narrow every demand number by the supply side. `worstPages <= maxPages`
 * holds by construction: pagesPerAngle is the floor of maxPages / angles, and
 * `reads` is capped by the pages actually available.
 */
export function researchQuota(supply: ResearchSupply): ResearchQuota {
  const maxSearches = Math.max(1, Math.floor(supply.maxSearches));
  const maxNoNewStreak = Math.max(1, Math.floor(supply.maxNoNewStreak));
  const maxPages = Math.max(1, Math.floor(supply.maxPages));
  const maxUrlsPerCall = Math.max(1, Math.floor(supply.maxUrlsPerCall));
  const angles = Math.min(RESEARCH_QUOTA.angles, maxSearches, maxPages);
  const pagesPerAngle = Math.max(1, Math.floor(maxPages / angles));
  const worstPages = angles * pagesPerAngle;
  const reads = Math.min(RESEARCH_QUOTA.reads, worstPages, maxPages);
  const searches = Math.min(RESEARCH_QUOTA.searches, maxSearches);
  return {
    searches,
    angles,
    pagesPerAngle,
    reads,
    worstPages,
    maxSearches,
    maxNoNewStreak,
    maxPages,
    maxUrlsPerCall,
  };
}

/** The one rule a research domain needs even when it has no fetch tool. */
export const RESEARCH_LEDGER_NOTE = "After your answer, a ledger line is filled in by the tool using real tool counts; do not write it yourself.";

/**
 * The full protocol text injected into the research domain's system prompt.
 * Every number comes from `researchQuota(supply)`; none is handwritten here,
 * so changing the supply constants changes the copy.
 */
export function researchProtocolText(supply: ResearchSupply): string {
  const q = researchQuota(supply);
  return [
    "# Research mode protocol",
    "",
    "You are in research mode. Follow this protocol for the whole conversation, including after any context compaction.",
    "",
    "## Quota",
    "Before the final answer:",
    "- Run at least " + q.searches + " searches in total, and at most " + q.maxSearches + ".",
    "- Cover at least " + q.angles + " distinct search angles. Use different queries aimed at different sub-questions, not rewordings of the same query.",
    "- Read at least " + q.reads + " full pages with the fetch tool (use the m:<rowId> handles from search results). Keep at most " + q.pagesPerAngle + " page(s) per angle, and at most " + q.worstPages + " pages across all angles; the whole run can read at most " + q.maxPages + " new pages, and one fetch call takes at most " + q.maxUrlsPerCall + " handles.",
    "",
    "Searching also stops when " + q.maxNoNewStreak + " consecutive searches return no new results. If a search or page limit is reached, stop calling that tool and answer from the evidence already gathered. If you could not read a page or verify a claim, write the gap in gaps instead of pretending you read it.",
    "",
    "## Progress line",
    "In every round before the final answer, end your message with one line in this exact format:",
    "",
    "searches: <n> | angles: <n> | full reads: <n> | gaps: <text>",
    "",
    "Count only tool results that actually came back. In the final answer do not write this line.",
    "",
    RESEARCH_LEDGER_NOTE,
  ].join("\n");
}

/** The run's research caps; non-null arms the ledger for this turn. */
export interface ResearchLedgerQuota {
  searches: number;
  pages: number;
}

/** Tool-counted facts about one research turn, read after the run settles. */
export interface ResearchLedger {
  /**
   * Armed caps, or null when the turn did not arm research mode. Per #995,
   * non-null is the print switch and #1001 exposes this object over MCP.
   */
  quota: ResearchLedgerQuota | null;
  /** Searches that returned normally. */
  searches: number;
  /** Distinct normalized queries from searches that returned normally. */
  queries: number;
  /** Maximum pages-read count reported by fetch results. */
  pagesRead: number;
  /** Page budget, or null when the domain has no fetch tool. */
  pageCap: number | null;
  /** Distinct result hosts across successful searches. */
  hosts: number;
  /** All tool calls that ended in an error or cancellation, host tools included (#995). */
  failed: number;
}

/** The user-visible ledger line. Pure: all numbers are already counted. */
export function researchLedgerLine(ledger: ResearchLedger): string {
  const pages = ledger.pageCap === null ? "n/a" : ledger.pagesRead + "/" + ledger.pageCap;
  return "研究账：搜索 " + ledger.searches + " 次 · 检索词 " + ledger.queries +
    " 个 · 读页 " + pages + " · 域名 " + ledger.hosts + " 个 · 失败 " + ledger.failed + " 次";
}

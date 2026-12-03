// How deep a research call goes, in one place. The model-facing schema and the
// round loop both read this table, so the promise a host sees and the count the
// loop runs cannot drift apart. No imports: the schema leaf bundles this file
// (apps/dsh-plugin) and must not pull the retriever in behind it.
export const RESEARCH_DEPTH_ROUNDS = {
  brief: 1,
  standard: 2,
  deep: 3,
} as const;

export type ResearchDepth = keyof typeof RESEARCH_DEPTH_ROUNDS;

/** The depth values in table order; the schema's union is built from this list. */
export const RESEARCH_DEPTHS: readonly ResearchDepth[] = Object.freeze(
  Object.keys(RESEARCH_DEPTH_ROUNDS) as ResearchDepth[],
);

/** The `depth` argument's description, built from the same table. */
export const RESEARCH_DEPTH_DESCRIPTION =
  "Research depth: brief (" + RESEARCH_DEPTH_ROUNDS.brief + " round), standard (" +
  RESEARCH_DEPTH_ROUNDS.standard + " rounds), deep (" + RESEARCH_DEPTH_ROUNDS.deep + " rounds)";

/** Rounds a depth asks for. An unknown value runs one round, as the old ternary did. */
export function researchRoundCount(depth: ResearchDepth): number {
  return RESEARCH_DEPTH_ROUNDS[depth] ?? RESEARCH_DEPTH_ROUNDS.brief;
}

/**
 * The query a round sends. Round 0 is the question as asked; later rounds
 * append " (round n)", where n is 1-based (round 1 sends "(round 2)").
 */
export function nextQuery(round: number, question: string): string {
  return round === 0 ? question : question + " (round " + (round + 1) + ")";
}

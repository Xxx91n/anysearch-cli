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

/** The stop conditions of the research loop, as one sentence. The model-facing
 * depth copy and the tool description both read the same constant, so the
 * three reasons a call ends early cannot drift between them. */
export const RESEARCH_STOP_RULES =
  "The call stops early when a round brings no new URLs, the evidence is already enough, or there is no new question";

/** The `depth` argument's description, built from the same table. Each value is
 * a cap, not a promise: the loop stops as soon as one of the stop rules holds. */
export const RESEARCH_DEPTH_DESCRIPTION =
  "Research depth: brief (at most " + RESEARCH_DEPTH_ROUNDS.brief + " round), standard (at most " +
  RESEARCH_DEPTH_ROUNDS.standard + " rounds), deep (at most " + RESEARCH_DEPTH_ROUNDS.deep +
  " rounds). " + RESEARCH_STOP_RULES;

/** Rounds a depth asks for. An unknown value runs one round, as the old ternary did. */
export function researchRoundCount(depth: ResearchDepth): number {
  return RESEARCH_DEPTH_ROUNDS[depth] ?? RESEARCH_DEPTH_ROUNDS.brief;
}

import type { KernelToolName } from '@anysearch-cli/kernel/tool-json-schemas';

/** Milliseconds before the dsh tool call gives up, keyed by the five wire names. */
export const ANS_TOOL_TIMEOUTS: Record<KernelToolName, number> = {
  search_web: 30_000,
  research_web: 300_000,
  recall_memory: 15_000,
  query_knowledge: 60_000,
  ans_chat: 300_000,
};

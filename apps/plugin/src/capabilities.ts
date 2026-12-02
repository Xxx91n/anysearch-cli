// Capability table — one source for the three places the product lists its
// tools: the runtime routing card, skills/ans/SKILL.md (## Tools and
// ## Decision tree), and this package's AGENTS.md tool whitelist.
//
// Design: one row per intent. A row names the MCP tool, the CLI command that
// does the same job without MCP (absent when the CLI has no equivalent), one
// plain sentence about what it does, and when to pick it. The renderers below
// turn rows into prose; no document keeps its own copy of the list. Generated
// documents are checked against HEAD the way gen-claude-configs.mjs is, so a
// hand edit is caught after it is committed instead of being silently
// overwritten by the build.

export interface Capability {
  /** MCP tool name as the server registers it. */
  mcpTool: string;
  /** CLI command for the same job; absent when the CLI has no equivalent. */
  cliCommand?: string;
  /** One sentence: what it does. */
  purpose: string;
  /** One sentence: when an agent should pick it. No trailing period. */
  trigger: string;
}

export const CAPABILITIES: readonly Capability[] = [
  {
    mcpTool: "search_web",
    cliCommand: "ans search --json",
    purpose: "Search the web right now across several sources, drop duplicates and merge the ranked lists into one order.",
    trigger: "You need fresh facts, current events, or a quick answer",
  },
  {
    mcpTool: "research_web",
    cliCommand: "ans chat -p",
    purpose: "Deep research: runs for several rounds, checks the sources and writes up what it found; use ans_chat when the work needs several tools in a row.",
    trigger: "The question needs several rounds of searching and a written answer",
  },
  {
    mcpTool: "recall_memory",
    purpose: "Look through research results already kept in local memory, using FTS5 keyword search.",
    trigger: "You may have looked this up before, or you want to reuse an earlier result",
  },
  {
    mcpTool: "query_knowledge",
    purpose: "Search the organization's own knowledge base through the active domain's retrieval adapter.",
    trigger: "The answer should come from internal documents, not the open web",
  },
  {
    mcpTool: "ans_chat",
    cliCommand: "ans consolidate --session <id>",
    purpose: "Save selected stored materials as long-term knowledge: call ans_chat with operation=\"consolidate\" and a scope (a session or memory ids); one reliable material can correct existing knowledge with allowSingleEvidence, and there is no whole-archive mode.",
    trigger: "The results are worth keeping and you can name the scope: a session or memory ids",
  },
];

/** The routing card every wired host sees at session start. */
export function renderCard(capabilities: readonly Capability[]): string {
  return [
    "[anysearch plugin active]",
    "Tools available (ans_* prefix):",
    ...capabilities.map((capability) => "- " + capability.mcpTool + ": " + capability.purpose),
    "",
    "Trigger rules:",
    ...capabilities.map((capability) => "- " + capability.trigger + " -> " + capability.mcpTool),
    "",
    "Fail-open: if anysearch server is down, tools degrade gracefully (no block).",
    "For detailed guidance: see SKILL.md (ans skill).",
  ].join("\n");
}

/** The `## Tools` section of skills/ans/SKILL.md. */
export function renderSkillTools(capabilities: readonly Capability[]): string {
  return capabilities
    .map((capability) => {
      const cli = capability.cliCommand ? " Without MCP: `" + capability.cliCommand + "`." : "";
      return "- **" + capability.mcpTool + "** — " + capability.purpose + cli;
    })
    .join("\n");
}

/** The `## Decision tree` section of skills/ans/SKILL.md. */
export function renderSkillDecisionTree(capabilities: readonly Capability[]): string {
  return capabilities
    .map((capability, index) => index + 1 + ". " + capability.trigger + " -> " + capability.mcpTool)
    .join("\n");
}

/** The `## Tool whitelist` section of this package's AGENTS.md. */
export function renderToolWhitelist(capabilities: readonly Capability[]): string {
  const intro =
    "These are the tools the anysearch plugin handles. All use the `ans_*` prefix. " +
    "A host may add its own prefix, for example `mcp__anysearch__search_web`.";
  return [
    intro,
    "",
    ...capabilities.map((capability) => {
      const lowerPurpose = capability.purpose.charAt(0).toLowerCase() + capability.purpose.slice(1);
      return "- `ans_" + capability.mcpTool + "` — " + lowerPurpose;
    }),
  ].join("\n");
}

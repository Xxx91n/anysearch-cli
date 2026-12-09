// Capability table — one source for the four lists rendered from it: the
// runtime routing card, skills/ans/SKILL.md (## Tools and ## Decision tree),
// this package's AGENTS.md capabilities section, and the CLI-only SKILL.md
// that `ans host connect` writes for instruction hosts.
//
// One row per intent: MCP tool name, CLI commands for the same job without MCP
// (empty when the CLI has no equivalent), one sentence on what it does, and
// when to pick it. The renderers below turn rows into prose; generated files
// are compared with HEAD, so a hand edit is caught after it is committed.
// The rest of SKILL.md (frontmatter, When to use, Anti-patterns) is
// hand-written guidance, not generated. The mcpTool values mirror the kernel
// tool-name table (`KERNEL_TOOL_NAMES`); a test keeps the two sets equal. The
// matchers in hooks/core.ts and host-matchers.ts derive from that table too,
// so this table only carries the wording and the CLI column.
//
// Exported as `@anysearch-cli/plugin/capabilities` for the CLI's read-only
// skill.

import type { KernelToolName } from "@anysearch-cli/kernel/tool-json-schemas";

export interface Capability {
  /** MCP tool name as the server registers it. */
  mcpTool: KernelToolName;
  /** CLI commands for the same job; absent when the CLI has no equivalent. */
  cliCommands?: readonly string[];
  /** One sentence: what it does. */
  purpose: string;
  /** One sentence: when an agent should pick it. No trailing period. */
  trigger: string;
}

export const CAPABILITIES: readonly Capability[] = [
  {
    mcpTool: "search_web",
    cliCommands: ["ans search --json"],
    purpose: "Search the web right now across several sources, drop duplicates and merge the ranked lists into one order.",
    trigger: "You need fresh facts, current events, or a quick answer",
  },
  {
    mcpTool: "research_web",
    purpose: "Deep research: returns merged results, with the citations in its text output, and an evidence check.",
    trigger: "You need citations before relying on the result",
  },
  {
    mcpTool: "recall_memory",
    purpose: "Look through research results already kept in local memory, using FTS5 keyword search; when they already answer the question, skip the repeat search.",
    trigger: "You may have looked this up before, or you want to reuse an earlier result",
  },
  {
    mcpTool: "query_knowledge",
    purpose: "Search the organization's own knowledge base through the active domain's retrieval adapter.",
    trigger: "The answer should come from internal documents, not the open web",
  },
  {
    mcpTool: "ans_chat",
    cliCommands: ["ans chat -p \"<question>\"", "ans consolidate --session <id>", "ans consolidate --memory <id>"],
    purpose: "Agent loop with retrieval augmentation: a conversation that can call several tools in a row; it can also save selected stored materials as long-term knowledge (name a session or memory ids; there is no whole-archive mode).",
    trigger: "The work needs several tools in a row, or the results are worth keeping and you can name the scope: a session or memory ids",
  },
];

/** The routing card every wired host sees at session start. */
export function renderCard(): string {
  return [
    "[anysearch plugin active]",
    "Tools available (ans_* prefix):",
    ...CAPABILITIES.map((capability) => "- " + capability.mcpTool + ": " + capability.purpose),
    "",
    "Trigger rules:",
    ...CAPABILITIES.map((capability) => "- " + capability.trigger + " -> " + capability.mcpTool),
    "",
    "Fail-open: if anysearch server is down, tools degrade gracefully (no block).",
    "For detailed guidance: see SKILL.md (ans skill).",
  ].join("\n");
}

/** A row the CLI face can serve. Every renderer that needs the CLI column uses this. */
function hasCli(capability: Capability): capability is Capability & { cliCommands: readonly string[] } {
  return capability.cliCommands !== undefined && capability.cliCommands.length > 0;
}

/** The `## Tools` section of skills/ans/SKILL.md. */
export function renderSkillTools(): string {
  return CAPABILITIES
    .map((capability) => {
      const cli = hasCli(capability)
        ? " Without MCP: " + capability.cliCommands.map((command) => "`" + command + "`").join(" or ") + "."
        : "";
      return "- **" + capability.mcpTool + "** — " + capability.purpose + cli;
    })
    .join("\n");
}

/** The `## Decision tree` section of skills/ans/SKILL.md. */
export function renderSkillDecisionTree(): string {
  return CAPABILITIES
    .map((capability, index) => index + 1 + ". " + capability.trigger + " -> " + capability.mcpTool)
    .join("\n");
}

/**
 * The `## When to use` list for the CLI-only skill. Filtered like the command
 * list: a host without MCP must not be told an intent the CLI cannot serve.
 */
export function renderCliSkillTriggers(): string {
  return CAPABILITIES.filter(hasCli).map((capability) => "- " + capability.trigger).join("\n");
}

/**
 * The `## Commands` section for the CLI-only skill. Rows with no CLI command are
 * omitted: the CLI face is narrower than the MCP face, and a host without MCP
 * must not be told to call a tool it does not have.
 */
export function renderCliSkillCommands(): string {
  return CAPABILITIES
    .filter(hasCli)
    .map((capability) =>
      "- " + capability.cliCommands.map((command) => "`" + command + "`").join(" / ") + ": " + capability.purpose)
    .join("\n");
}

/** The `## Capabilities` section of this package's AGENTS.md. */
export function renderAgentsCapabilities(): string {
  const intro =
    "These are the tools the anysearch plugin handles. All use the `ans_*` prefix. " +
    "A host may add its own prefix, for example `mcp__anysearch__search_web`.";
  return [
    intro,
    "",
    ...CAPABILITIES.map((capability) => {
      const name = capability.mcpTool.startsWith("ans_") ? capability.mcpTool : "ans_" + capability.mcpTool;
      return "- `" + name + "` — " + capability.purpose;
    }),
  ].join("\n");
}

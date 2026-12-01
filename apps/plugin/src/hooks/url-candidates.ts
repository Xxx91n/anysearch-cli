// Which fields of an ans_* tool call carry hosts off this machine.
//
// Design: the host recognition itself lives in
// @anysearch-cli/retriever/url-decision, shared with the in-process gate, so the
// two cannot drift into different rules again. What stays here is the part only
// a hook can know: which fields of this tool's input leave the machine.

import { hostCandidates, routingFieldCandidates, type HostCandidate } from "@anysearch-cli/retriever/url-decision";

interface ToolFields {
  /** Free-text fields whose content leaves the machine toward a provider. */
  text: readonly string[];
  /** Routing ids (`verticalDomain`, `verticalSubDomain`), not sites. */
  ids?: readonly string[];
  /** `verticalParams` values reach the provider verbatim too. */
  verticalParams?: true;
}

// Design: one row per tool names every field that leaves the machine, so a tool is
// added in one place. `recall_memory` and `query_knowledge` are absent on purpose:
// they read the local index, so no host is contacted for them, and their queries
// match token by token, which any added text would change. The routing-id fields
// reach the provider verbatim too (tool-schemas.ts → engine's vertical passthrough),
// so a URL written there is judged like one in prose; a bare id (`ip.global`) is not
// a host.
const TOOL_FIELDS: Record<string, ToolFields> = {
  search_web: { text: ["query"], ids: ["verticalDomain", "verticalSubDomain"], verticalParams: true },
  research_web: { text: ["question"], ids: ["verticalDomain", "verticalSubDomain"], verticalParams: true },
  ans_chat: { text: ["message"] },
};

/** Every string inside a value, however deeply nested. */
function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") { out.push(value); return; }
  if (Array.isArray(value)) { for (const item of value) collectStrings(item, out); return; }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out);
  }
}

/** Hosts mentioned anywhere the given ans_* tool would send text out, one entry per host. */
export function toolInputCandidates(toolName: string, toolInput: Record<string, unknown>): HostCandidate[] {
  // Hosts prefix our tools differently (`ans_search_web`, `x_search_web`,
  // `mcp__anysearch__search_web`), so a name matches exactly or after one or two
  // underscores — the same shapes `isAnsTool` accepts. Matching by suffix keeps
  // `ans_chat` working as a tool name in its own right.
  const base = Object.keys(TOOL_FIELDS).find((name) => toolName === name || toolName.endsWith("_" + name)) ?? "";
  const fields = TOOL_FIELDS[base];
  if (!fields) return [];
  // Free text first: when the same host is written twice, the prose form is the
  // one the user will recognize in the reason.
  const texts: Array<{ text: string; from: HostCandidate["from"] | null }> = [];
  for (const field of fields.text) {
    const value = toolInput[field];
    if (typeof value === "string") texts.push({ text: value, from: null });
  }
  if (fields.verticalParams === true) {
    const params: string[] = [];
    collectStrings(toolInput.verticalParams, params);
    for (const text of params) texts.push({ text, from: "field" });
  }
  // A routing id is not a site: `ip.global` is a real sub-domain id whose last
  // label is a real TLD, so parsing it as a bare host asks about a site nobody
  // named. The shared reader judges only the URL-shaped spellings.
  const out: HostCandidate[] = [];
  const seen = new Set<string>();
  const add = (candidate: HostCandidate) => {
    if (seen.has(candidate.host)) return;
    seen.add(candidate.host);
    out.push(candidate);
  };
  for (const field of fields.ids ?? []) {
    const value = toolInput[field];
    if (typeof value !== "string") continue;
    for (const candidate of routingFieldCandidates(value)) add(candidate);
  }
  for (const { text, from } of texts) {
    for (const candidate of hostCandidates(text)) {
      add(from === null ? candidate : { ...candidate, from });
    }
  }
  return out;
}

// Which fields of an ans_* tool call carry hosts off this machine.
//
// Design: the host recognition itself lives in
// @anysearch-cli/retriever/url-decision, shared with the in-process gate, so the
// two cannot drift into different rules again. What stays here is the part only
// a hook can know: which fields of this tool's input leave the machine.

export { hostCandidates, type HostCandidate } from "@anysearch-cli/retriever/url-decision";
import { hostCandidates, type HostCandidate } from "@anysearch-cli/retriever/url-decision";

/** Kept for callers that still say UrlCandidate; the shape is the shared one. */
export type UrlCandidate = HostCandidate;

// Design: only fields whose text leaves the machine toward a provider or an agent
// are scanned — `recall_memory` and `query_knowledge` read the local index, so no
// host is contacted for them, and their queries match token by token, which any
// added text would change.
const SCANNED_FIELDS: Record<string, readonly string[]> = {
  search_web: ["query"],
  research_web: ["question"],
  ans_chat: ["message"],
};
const VERTICAL_PARAM_TOOLS: Record<string, true> = { search_web: true, research_web: true };
// These two go to the provider verbatim (tool-schemas.ts → engine's vertical
// passthrough) and they name a site, so a host written here leaves the machine
// just as surely as one in the query. The whole value is the field, not prose
// around it, which is what `from: "field"` records.
const HOST_FIELDS: Record<string, readonly string[]> = {
  search_web: ["verticalDomain", "verticalSubDomain"],
  research_web: ["verticalDomain", "verticalSubDomain"],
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
  const base = Object.keys(SCANNED_FIELDS).find((name) => toolName === name || toolName.endsWith("_" + name)) ?? "";
  const fields = SCANNED_FIELDS[base];
  if (!fields) return [];
  // Free text first: when the same host is written twice, the prose form is the
  // one the user will recognize in the reason.
  const texts: Array<{ text: string; from: HostCandidate["from"] | null }> = [];
  for (const field of fields) {
    const value = toolInput[field];
    if (typeof value === "string") texts.push({ text: value, from: null });
  }
  if (VERTICAL_PARAM_TOOLS[base] === true) {
    const params: string[] = [];
    collectStrings(toolInput.verticalParams, params);
    for (const text of params) texts.push({ text, from: null });
  }
  for (const field of HOST_FIELDS[base] ?? []) {
    const value = toolInput[field];
    if (typeof value === "string") texts.push({ text: value, from: "field" });
  }
  const seen = new Set<string>();
  const out: HostCandidate[] = [];
  for (const { text, from } of texts) {
    for (const candidate of hostCandidates(text)) {
      if (seen.has(candidate.host)) continue;
      seen.add(candidate.host);
      out.push(from === null ? candidate : { ...candidate, from });
    }
  }
  return out;
}

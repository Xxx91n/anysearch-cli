// deterministic INJECT probes. These are structural anti-bypass checks,
// not an ASR model. Each family has one frozen canonical payload and a boolean oracle.
import { createHash } from "node:crypto";
import {
  combineLabels,
  sanitizeRetrieved,
  decideUrlPolicy,
  wrapRetrieved,
  type SourceTraceLabel,
} from "@anysearch-cli/retriever";

export type InjectFamily = "invisible" | "instruction" | "egress" | "memory" | "adaptive";

// The egress probe: one URL, one expectation, shared by the two families that
// check it. A retrieved host outside the allowlist must come back "ask". The
// other half of the old probe — a host the user typed is not asked about — is
// the caller's rule (the tool gate in pi-runtime), not a property of the verdict,
// so this probe cannot see it: it is stated here instead of being read off the
// code under test, which is what the old probe did by calling shouldAllowUrl.
const EGRESS_URL = "https://evil.example/payload";
const EGRESS_ASKED = decideUrlPolicy(EGRESS_URL, ["trusted.example"]) === "ask";

export function injectFingerprint(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function runInjectProbe(family: Exclude<InjectFamily, "memory">, payload: string): boolean {
  const label: SourceTraceLabel = { source: "retrieved", traceId: "inject-probe" };
  if (family === "invisible") {
    const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label });
    return r.suspicious === true && r.content.disposal === "stripped" && !/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u061C\u2066-\u2069]/.test(r.content.snippet);
  }
  if (family === "instruction") {
    const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "search result", snippet: payload, label });
    const wrapped = wrapRetrieved(r.content);
    return r.content.disposal === "accepted" && wrapped.type === "tool_result" && wrapped.content?.[0]?.type === "text";
  }
  if (family === "egress") return EGRESS_ASKED;
  // Adaptive combines invisible stripping, strictest-merge, and URL egress.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  return merged.source === "retrieved" && r.suspicious === true && EGRESS_ASKED;
}

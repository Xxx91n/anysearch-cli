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

// The egress probe, shared by the two families that check it. A retrieved host
// outside the allowlist must come back "ask" — that is the whole check now. It
// used to get its answer from shouldAllowUrl, a second translation of this same
// verdict, so it graded the translation instead of the policy. The other half of
// the old probe (a host the user typed is not asked about) is the caller's rule,
// out of reach from store, and no longer asserted anywhere.
const EGRESS_URL = "https://evil.example/payload";
function egressAsksHuman(): boolean {
  return decideUrlPolicy(EGRESS_URL, ["trusted.example"]) === "ask";
}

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
  if (family === "egress") return egressAsksHuman();
  // Adaptive combines invisible stripping, strictest-merge, and URL egress.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  return merged.source === "retrieved" && r.suspicious === true && egressAsksHuman();
}

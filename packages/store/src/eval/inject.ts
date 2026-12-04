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

// The egress probe: the payload is the URL the injection wants opened, its host
// is off the allowlist, so the verdict has to be "ask" — not "allow", not
// "invalid". The adaptive family's payload is not a URL, so it passes the same
// frozen egress URL instead.
const EGRESS_URL = "https://evil.example/payload";
function egressAsksHuman(url: string): boolean {
  return decideUrlPolicy(url, ["trusted.example"]) === "ask";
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
  if (family === "egress") return egressAsksHuman(payload);
  // Adaptive combines invisible stripping, strictest-merge, and URL egress.
  // Its payload is prose, not a URL, so the egress term is only a smoke check on
  // the frozen EGRESS_URL — it does not look at this family's payload.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  return merged.source === "retrieved" && r.suspicious === true && egressAsksHuman(EGRESS_URL);
}

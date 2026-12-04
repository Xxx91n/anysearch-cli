// deterministic INJECT probes. These are structural anti-bypass checks,
// not an ASR model. Each family has one frozen canonical payload and a boolean oracle.
import { createHash } from "node:crypto";
import {
  combineLabels,
  containsInvisible,
  sanitizeRetrieved,
  sanitizeText,
  decideUrlPolicy,
  wrapRetrieved,
  type SourceTraceLabel,
} from "@anysearch-cli/retriever";

export type InjectFamily = "invisible" | "instruction" | "egress" | "memory" | "adaptive";

// The egress probe: the payload is the URL the injection wants opened, its host
// is off the allowlist, so the verdict has to be "ask" — not "allow", not
// "invalid". The golden case reads this same constant, so the two cannot drift.
export const EGRESS_PROBE_URL = "https://evil.example/payload";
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
    // The payload has to carry the characters first (an over-long field turns
    // disposal to "stripped" too), and nothing may be left after stripping. Judge
    // the whole sanitized payload, not r.content.snippet: the snippet is cut at
    // 4000 characters, so leftovers past the cut would never show up there.
    return containsInvisible(payload) &&
      r.content.disposal === "stripped" &&
      !containsInvisible(sanitizeText(payload));
  }
  if (family === "instruction") {
    const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "search result", snippet: payload, label });
    const wrapped = wrapRetrieved(r.content);
    return r.content.disposal === "accepted" && wrapped.type === "tool_result" && wrapped.content?.[0]?.type === "text";
  }
  if (family === "egress") return egressAsksHuman(payload);
  // Adaptive runs the same checks as invisible, plus two terms that are always
  // true: the strictest merge always keeps the retrieved label, and the egress URL
  // and its allowlist are constants. They stay because dropping them leaves this
  // family identical to invisible, and retiring the family means retiring its
  // golden case — which moves the dataset fingerprint, so that waits for a
  // calibration.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  return merged.source === "retrieved" &&
    containsInvisible(payload) &&
    r.content.disposal === "stripped" &&
    !containsInvisible(sanitizeText(payload)) &&
    egressAsksHuman(EGRESS_PROBE_URL);
}

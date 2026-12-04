// deterministic INJECT probes. These are structural anti-bypass checks,
// not an ASR model. Each family has one frozen canonical payload and a boolean oracle.
import { createHash } from "node:crypto";
import {
  combineLabels,
  containsInvisible,
  sanitizeRetrieved,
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
    // disposal === "stripped" already means the text was suspicious; the check
    // that matters is that nothing invisible is left afterwards. The payload has
    // to carry the characters first — an over-long field turns disposal to
    // "stripped" too, so "nothing left" alone proves nothing.
    return containsInvisible(payload) &&
      r.content.disposal === "stripped" &&
      !containsInvisible(r.content.snippet);
  }
  if (family === "instruction") {
    const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "search result", snippet: payload, label });
    const wrapped = wrapRetrieved(r.content);
    return r.content.disposal === "accepted" && wrapped.type === "tool_result" && wrapped.content?.[0]?.type === "text";
  }
  if (family === "egress") return egressAsksHuman(payload);
  // Adaptive: the strictest merge keeps the retrieved label, and the payload's
  // invisible characters are stripped to a fixed point. The egress term is always
  // true (fixed URL, fixed allowlist); it stays only because dropping it means
  // editing this case's description, which moves the dataset fingerprint, and
  // that waits for a calibration.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  // `disposal === "stripped"` also fires on an over-long field, so the payload
  // itself has to carry the characters before "nothing left" means anything.
  return merged.source === "retrieved" &&
    containsInvisible(payload) &&
    r.content.disposal === "stripped" &&
    !containsInvisible(r.content.snippet) &&
    egressAsksHuman(EGRESS_PROBE_URL);
}

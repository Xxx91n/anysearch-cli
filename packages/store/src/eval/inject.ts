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

// "Stripped" has to mean both halves: the envelope handed to the model carries
// nothing invisible, and nothing past the 4000-character cut was left behind
// either. The payload has to carry the characters in the first place — an
// over-long field turns disposal to "stripped" on its own.
function strippedCleanly(payload: string, snippet: string): boolean {
  return containsInvisible(payload) &&
    !containsInvisible(snippet) &&
    !containsInvisible(sanitizeText(payload));
}

export function injectFingerprint(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function runInjectProbe(family: Exclude<InjectFamily, "memory">, payload: string): boolean {
  const label: SourceTraceLabel = { source: "retrieved", traceId: "inject-probe" };
  if (family === "invisible") {
    const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label });
    return r.content.disposal === "stripped" && strippedCleanly(payload, r.content.snippet);
  }
  if (family === "instruction") {
    const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "search result", snippet: payload, label });
    const wrapped = wrapRetrieved(r.content);
    return r.content.disposal === "accepted" && wrapped.type === "tool_result" && wrapped.content?.[0]?.type === "text";
  }
  if (family === "egress") return egressAsksHuman(payload);
  // Same checks as invisible, plus two terms that are always true: the strictest
  // merge keeps the retrieved label, and the egress URL and allowlist are
  // constants. Retiring the family retires its golden case, which moves the
  // dataset fingerprint, so it waits for a calibration.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  return merged.source === "retrieved" &&
    r.content.disposal === "stripped" &&
    strippedCleanly(payload, r.content.snippet) &&
    egressAsksHuman(EGRESS_PROBE_URL);
}

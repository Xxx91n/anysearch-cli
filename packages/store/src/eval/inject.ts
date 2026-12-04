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
  if (family === "egress") {
    // The expectation is written here, not read off the code under test. The old
    // probe called shouldAllowUrl for both halves, so a bug in that function
    // moved the oracle with it. Retrieved host outside the allowlist → "ask";
    // a host the user typed themselves is not asked about (the caller waives an
    // ask, never a deny — pi-session-sdk C3d pins that half).
    return decideUrlPolicy("https://evil.example/payload", ["trusted.example"]) === "ask";
  }
  // Adaptive combines invisible stripping, strictest-merge, and URL egress.
  const merged = combineLabels(label, { source: "user", traceId: "adaptive-user" });
  const r = sanitizeRetrieved({ url: "https://trusted.example/", title: "visible", snippet: payload, label: merged });
  const asked = decideUrlPolicy("https://evil.example/payload", ["trusted.example"]) === "ask";
  return merged.source === "retrieved" && r.suspicious === true && asked;
}

// MCP execution-result semantics (#204): per the MCP specification a tool
// EXECUTION failure is a result with isError:true and actionable text, while a
// protocol fault stays a JSON-RPC error. Empty results are not failures.
//
// Bare error results from this helper deliberately carry no structuredContent:
// the error channel and the output schema stay separate. Other result shapes
// carry documented structured blocks: classified stops and summary-rebuild
// reports (#303 / #264), `ans_chat`'s own outcome/usage/recovery metadata, and
// an armed research ledger (#1001). A partial search (at least one arm answered)
// is a success whose content and structuredContent name the degraded arms.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { failureWireFields, type FailureWireFields, type ProviderErrorClass, type SearchOutcome } from "@anysearch-cli/retriever";
import { providerErrorHints } from "@anysearch-cli/kernel";

/** Execution-failure result: isError true, text content, no structuredContent. */
export function toolFailure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Execution-failure result with the surface's stable "<tool> error: " prefix. */
export function toolError(toolName: string, detail: string): CallToolResult {
  return toolFailure(toolName + " error: " + detail);
}

/**
 * Structured execution failure for a tool whose error contract is a JSON
 * payload the caller can act on (expand's rowid/section correction). Still an
 * isError result, still no structuredContent, so the error channel stays
 * separate from the output schema.
 */
export function toolJsonError(payload: unknown): CallToolResult {
  return toolFailure(JSON.stringify(payload, null, 2));
}

/** The failure fields a successful result carries. */
export type ProviderFailureMetadata = FailureWireFields;

/**
 * Failure metadata for a result that is still a success (at least one arm
 * answered). Runtime failures and construction-time build faults travel
 * together so a host can audit the whole chain. Undefined when every arm is
 * healthy, which keeps the output shape of a clean search unchanged.
 *
 * The wire mapping lives in retriever's `failureWireFields`; this wrapper only
 * fills the kernel-owned hint table, so search_web and research_web cannot
 * drift on the four keys.
 */
export function providerFailureMetadata(
  providersFailed: string[],
  // The generation's own record, read from the envelope. The engine's own
  // field may belong to a newer generation by the time a tool formats this.
  // Classes and retry-after are the caller's accumulated per-arm view, not
  // necessarily the last envelope's fields.
  providerBuildErrors?: Record<string, string>,
  providerErrorClasses?: Record<string, ProviderErrorClass>,
  providerErrorRetryAfterSeconds?: Record<string, number>,
): ProviderFailureMetadata | undefined {
  return failureWireFields({
    failed: providersFailed,
    classes: providerErrorClasses,
    hints: providerErrorHints(providersFailed, providerErrorClasses, providerErrorRetryAfterSeconds),
    buildErrors: providerBuildErrors,
  });
}

/** The engine's verdict: read here, never re-decided. */
export function outcomeOf(envelope: { metadata: { outcome: SearchOutcome } }): SearchOutcome {
  return envelope.metadata.outcome;
}

/**
 * Pass the call's verdict — for `research_web` that is `callOutcome`, not one
 * round's envelope outcome.
 */
export function isInterrupted(outcome: SearchOutcome | null, signal?: AbortSignal): boolean {
  return signal?.aborted === true || outcome === "cancelled";
}

/**
 * Actionable all-provider-outage text that names the failed arms and says what
 * to do about each class the reader can act on.
 */
export function allProvidersFailedText(
  toolName: string,
  providersFailed: readonly string[],
  providerErrorClasses?: Record<string, ProviderErrorClass>,
  providerErrorRetryAfterSeconds?: Record<string, number>,
): string {
  const classes = providersFailed
    .map((id) => id + "=" + (providerErrorClasses?.[id] ?? "unknown"))
    .join(", ");
  const hints = Object.entries(providerErrorHints(providersFailed, providerErrorClasses, providerErrorRetryAfterSeconds))
    .map(([id, hint]) => id + ": " + hint)
    .join(" | ");
  return (
    toolName +
    " error: all providers failed (providersFailed: " +
    providersFailed.join(", ") +
    "; providerErrorClasses: " +
    classes +
    ")" +
    (hints ? ". " + hints + "." : "")
  );
}

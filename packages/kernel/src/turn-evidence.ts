// What one finished turn leaves behind: the sufficiency reround's rewritten
// tool result, and the memory anchor the pipeline consolidates.
//
// The installer (`attachPiAgentFinishTurn`), its four install guards and the
// call counter stay in pi-runtime (#913); so does the `context` hook that
// consumes the pending rewrite, because that is PI's request-ordering seam.
// This module is the plain body: no PI import, no session, plain message arrays.

import { estimateTranscriptTokens } from "./message-text";

/**
 * The little of a PI message this module reads. Structural on purpose: PI's
 * AgentMessage union is not imported here, so the tests drive plain objects.
 */
export interface TurnMessage {
  role?: string;
  toolCallId?: string;
  content?: unknown;
}

/** The gate's answer for one turn; only the fields this module reads. */
export interface TurnGateEnvelope {
  enrichedEnvelope: { results?: unknown[] } | null;
  hasRetrievalEvidence: boolean;
  targetMessageIndex: number;
}

export interface TurnEvidenceGate {
  evaluate(messages: TurnMessage[], signal?: AbortSignal): Promise<TurnGateEnvelope>;
  applyTo(messages: TurnMessage[], envelope: TurnGateEnvelope): TurnMessage[];
}

export interface TurnEvidencePipeline {
  consolidate(messages: TurnMessage[], totalTokens: number, hasRetrievalEvidence: boolean): Promise<void>;
}

/**
 * The gate's rewritten tool result, keyed by call so the next request can
 * apply it without resurrecting history compaction removed. `urls` are the
 * sources the model actually read and therefore the done event may report.
 */
export interface PendingToolResultEnrichment {
  toolCallId: string;
  text: string;
  urls: string[];
}

export type TurnEvidenceResult =
  /** The run was cancelled: stop before the memory path and PI's own hook. */
  | { kind: "end" }
  | { kind: "continue"; pending?: PendingToolResultEnrichment };

export interface TurnEvidenceRequest {
  messages: TurnMessage[];
  toolResults: ReadonlyArray<{ toolName?: unknown }>;
  /** PI's turn signal; absent on some paths. */
  signal?: AbortSignal;
  /** The run's cancellation scope (#259). */
  runSignal: AbortSignal;
  /** The provider-reported usage anchor; see resolveContextOccupancy. */
  lastUsageTokens: number;
  includeAnswer: boolean;
}

export interface TurnEvidenceDeps {
  gate?: TurnEvidenceGate;
  pipeline?: TurnEvidencePipeline;
}

// #113: current-context occupancy for the L0 watermark. `lastUsageTokens` is
// the provider-reported usage of the most recent assistant call; the estimate
// adds messages appended after that call (tool results, user turns) — exactly
// the lag window CodeRabbit flagged on PR #114. max() keeps a provider report
// that is larger than the local estimate from being under-counted.
export function resolveContextOccupancy(lastUsageTokens: number, messages: unknown[]): number {
  const estimated = estimateTranscriptTokens(messages);
  return Math.max(Number(lastUsageTokens) || 0, estimated);
}

/** The visible URL for one result; `extra.sourceUrl` wins over the retrieved URL. */
export function displaySourceUrl(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const url = "url" in result && typeof result.url === "string" ? result.url : undefined;
  const extra = "extra" in result && result.extra && typeof result.extra === "object" ? result.extra : undefined;
  const sourceUrl = extra && "sourceUrl" in extra ? extra.sourceUrl : undefined;
  if (typeof sourceUrl === "string" && sourceUrl) return sourceUrl;
  return url || undefined;
}

/**
 * Run the post-turn path once: an aborted turn ends here, a gate present
 * evaluates → applies → consolidates, a gate absent consolidates directly.
 * A memory fault is fail-open — it never ends the turn.
 */
export async function recordTurnEvidence(
  request: TurnEvidenceRequest,
  deps: TurnEvidenceDeps,
): Promise<TurnEvidenceResult> {
  if (request.signal?.aborted) return { kind: "end" };
  const messages = request.messages;
  const conversation = messages.filter((message) => message.role !== "system");
  // #113: current context occupancy, not cumulative run spend.
  const totalTokens = resolveContextOccupancy(request.lastUsageTokens, conversation);
  const hasSearchTurn = request.toolResults.some((result) => String(result.toolName ?? "").includes("search"));
  let pending: PendingToolResultEnrichment | undefined;
  // 3-line sequential call — evaluate -> applyTo -> consolidate.
  if (deps.gate && deps.pipeline) {
    try {
      // #259: hand the gate this run's cancellation scope, so a stop arriving
      // mid-evaluation (consumer closed the stream, timeout) stops the reround
      // and its archive write instead of letting it run on unattended.
      // Both signals count: PI's turn signal and the run scope. Honouring
      // only one means a stop arriving on the other is ignored and the
      // reround keeps running.
      const env = await deps.gate.evaluate(
        messages,
        AbortSignal.any([request.signal ?? request.runSignal, request.runSignal]),
      );
      const enriched = deps.gate.applyTo(messages, env);
      if (env.enrichedEnvelope !== null && enriched !== messages) {
        pending = pendingToolResultEnrichment(messages, enriched, env, request.includeAnswer);
      }
      await deps.pipeline.consolidate(enriched, totalTokens, env.hasRetrievalEvidence || hasSearchTurn);
    } catch { /* fail-open: a memory fault must not end the turn */ }
  } else if (deps.pipeline) {
    try { await deps.pipeline.consolidate(messages, totalTokens, hasSearchTurn); } catch { /* fail-open */ }
  }
  return pending ? { kind: "continue", pending } : { kind: "continue" };
}

/** Keep just the rewritten tool-result text; the rest of the array is PI's business. */
function pendingToolResultEnrichment(
  messages: TurnMessage[],
  enriched: TurnMessage[],
  env: TurnGateEnvelope,
  includeAnswer: boolean,
): PendingToolResultEnrichment | undefined {
  const toolCallId = String(messages[env.targetMessageIndex]?.toolCallId ?? "");
  const text = contentText(enriched[env.targetMessageIndex]);
  if (!toolCallId || !text) return undefined;
  const urls: string[] = [];
  for (const result of includeAnswer ? env.enrichedEnvelope?.results ?? [] : []) {
    const url = displaySourceUrl(result);
    if (url) urls.push(url);
  }
  return { toolCallId, text, urls };
}

/** Join one message's text blocks; anything that is not a text block contributes nothing. */
function contentText(message: TurnMessage | undefined): string {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (!block || typeof block !== "object" || !("text" in block)) return "";
    return typeof block.text === "string" ? block.text : "";
  }).join("");
}

// One reader for a model stream (#907).
//
// Design: `failed` and `truncated` stay separate because the existing callers
// report an errored turn differently from a cut-off one; collapsing them would
// make a `length` stop look like a provider fault.
//
// Six consumers used to walk the same event protocol by hand: accumulate
// `text_delta`, fall back to `text_end`, take usage off `done`, notice `error`.
// Every copy had its own idea of what a failed turn looked like, so a new PI
// event shape had to be learned six times. The protocol now lives here and the
// consumers read a plain result.

import type { ModelStream } from "./llm-port";

export interface CollectedStream {
  /** Streamed text, in arrival order. */
  text: string;
  /** The provider's spend, when the stream reported one. Absent stays absent. */
  usage?: unknown;
  /**
   * The turn failed: an `error` event or a throw from the stream. The text may
   * hold deltas that arrived before the failure and must not be used as a
   * finished answer.
   */
  failed: boolean;
  /**
   * The answer is a fragment: the stream threw, ended without a terminal event,
   * or a `done` said anything other than `stop`. Distinct from `failed` because
   * the existing callers report a cut-off answer differently from an error.
   */
  truncated: boolean;
}

/** Text carried by a terminal message, in either PI content shape. */
function textOfMessage(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (!("type" in block) || block.type !== "text") continue;
    if (!("text" in block)) continue;
    out += String(block.text ?? "");
  }
  return out;
}

/**
 * Read one stream to its end.
 *
 * Never throws: a stream fault is part of the answer (`failed`), because every
 * caller here treats a failed provider call as a value it must report or skip,
 * not an exception that unwinds the run.
 *
 * Text follows the repo's one event mapping: `text_delta` chunks win, and a
 * `text_end` (or a legacy monolithic `text` event) is read only when no delta
 * arrived, so the non-streamed fallback cannot duplicate the answer.
 */
export async function collectStream(stream: ModelStream): Promise<CollectedStream> {
  let text = "";
  let usage: unknown;
  let failed = false;
  let threw = false;
  let terminal = false;
  let reason: string | undefined;
  let textSeen = false;

  try {
    for await (const event of stream) {
      if (!event || typeof event !== "object") continue;
      if (event.type === "text_delta" && typeof event.delta === "string") {
        text += event.delta;
        textSeen = true;
        continue;
      }
      if (event.type === "text_end") {
        if (!textSeen && typeof event.content === "string" && event.content) {
          text = event.content;
          textSeen = true;
        }
        continue;
      }
      if (event.type === "text") {
        if (!textSeen && typeof event.text === "string" && event.text) {
          text = event.text;
          textSeen = true;
        }
        continue;
      }
      if (event.type === "done") {
        terminal = true;
        reason = event.reason;
        usage = event.message?.usage;
        if (!text && event.message) {
          text = textOfMessage(event.message);
          textSeen = text.length > 0;
        }
        continue;
      }
      if (event.type === "error") {
        terminal = true;
        failed = true;
        reason = event.reason;
        const errorUsage = event.error?.usage;
        if (errorUsage !== undefined) usage = errorUsage;
        continue;
      }
      // Any other event (`thinking_delta`, `toolcall_delta`, `start`, ...) is
      // not answer text. Reading their `delta` would paste reasoning or tool
      // JSON into a summary, which `message-text.ts` already pinned as wrong.
    }
  } catch {
    threw = true;
    failed = true;
  }

  if (threw) return { text, failed, truncated: true, ...(usage === undefined ? {} : { usage }) };
  if (failed) return { text, failed: true, truncated: false, ...(usage === undefined ? {} : { usage }) };
  if (!terminal) return { text, failed: false, truncated: true, ...(usage === undefined ? {} : { usage }) };
  // `done` without a reason is an old, still-successful shape. Only an explicit
  // non-`stop` terminal (a token cut-off, a deferred answer) is a fragment.
  const truncated = reason !== undefined && reason !== "stop";
  return { text, failed: false, truncated, ...(usage === undefined ? {} : { usage }) };
}

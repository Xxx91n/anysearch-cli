// Read a model stream into one plain result: `text_delta` accumulates,
// `text_end` / `done.message` fill in, `done` carries usage and the stop reason,
// `error` marks the turn failed. Consumers read this result instead of walking
// PI's event protocol themselves.

import { mapAssistantMessageEvent, readMessageText } from "./message-text";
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
  /** The answer is a fragment: the stream threw, ended without a terminal event, or a `done` said anything other than `stop`. */
  truncated: boolean;
  /** The thrown error's message, or the `error` event's `errorMessage`. */
  errorMessage?: string;
  /** No failure and no explicit non-`stop` terminal. A no-terminal legacy stream is accepted too; `truncated` is the completeness flag. */
  accepted: boolean;
}

/**
 * Read a stream (or the factory that makes one) to its end.
 *
 * Never throws: a synchronous refusal by the factory, a throw mid-read and an
 * `error` event all come back as `failed`, because every caller here reports or
 * skips a failed provider call instead of unwinding the run.
 */
export async function collectStream(source: ModelStream | (() => ModelStream)): Promise<CollectedStream> {
  let stream: ModelStream;
  try {
    stream = typeof source === "function" ? source() : source;
  } catch (error) {
    // The factory refused before a stream existed.
    return {
      text: "",
      failed: true,
      truncated: true,
      accepted: false,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  let text = "";
  let usage: unknown;
  let terminal = false;
  let reason: string | undefined;
  const seen = { textSeen: false };

  try {
    for await (const event of stream) {
      if (!event || typeof event !== "object") continue;
      const mapped = mapAssistantMessageEvent(event, seen);
      if (mapped?.type === "text") {
        text += mapped.content;
        continue;
      }
      if (event.type === "done") {
        terminal = true;
        reason = event.reason;
        usage = event.message?.usage;
        // PI's terminal message carries the whole reply; it wins over streamed
        // deltas (which may only be a placeholder) when it has text.
        if (event.message) {
          const complete = readMessageText(event.message)?.text ?? "";
          if (complete) {
            text = complete;
            seen.textSeen = true; // a later `text_end` would repeat this text
          }
        }
        continue;
      }
      if (event.type === "error") {
        terminal = true;
        // An `error` is a failure regardless of the reason it names.
        // A `done` that arrived before this error already reported the spend;
        // only overwrite it when the error carries its own usage.
        if (event.error?.usage !== undefined) usage = event.error.usage;
        const errorMessage = event.error?.errorMessage;
        return {
          text,
          failed: true,
          truncated: false,
          accepted: false,
          ...(usage === undefined ? {} : { usage }),
          ...(errorMessage === undefined ? {} : { errorMessage }),
        };
      }
      // Any other event (`thinking_delta`, `toolcall_delta`, `start`, ...) is
      // not answer text. Reading their `delta` would paste reasoning or tool
      // JSON into a summary; `message-text.ts` already drops them.
    }
  } catch (error) {
    return {
      text,
      failed: true,
      truncated: true,
      accepted: false,
      ...(usage === undefined ? {} : { usage }),
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  // No terminal event: the text is still what the provider sent, so consumers
  // that accept the legacy text-only shape keep it; `truncated` says why.
  if (!terminal) return { text, failed: false, truncated: true, accepted: true, ...(usage === undefined ? {} : { usage }) };
  // `done` without a reason is an old, still-successful shape. Only an explicit
  // non-`stop` terminal (a token cut-off, a deferred answer) is a fragment.
  const truncated = reason !== undefined && reason !== "stop";
  return {
    text,
    failed: false,
    truncated,
    accepted: !truncated,
    ...(usage === undefined ? {} : { usage }),
  };
}

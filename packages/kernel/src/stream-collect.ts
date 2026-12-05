// One reader for a model stream (#907).
//
// Design: `failed` and `truncated` stay separate because the existing callers
// report an errored turn differently from a cut-off one; `reason` is kept so a
// caller can tell a normal `stop` from a `length` cut. Collapsing them would
// make a cut-off answer look like a provider fault.
//
// Six consumers used to walk the same event protocol by hand: accumulate
// `text_delta`, fall back to `text_end`, take usage off `done`, notice `error`.
// Every copy had its own idea of what a failed turn looked like, so a new PI
// event shape had to be learned six times. The protocol now lives here and the
// consumers read a plain result.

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
  /**
   * The answer is a fragment: the stream threw, ended without a terminal event,
   * or a `done` said anything other than `stop`. Distinct from `failed` because
   * the existing callers report a cut-off answer differently from an error.
   * A legacy stream that only emits text and then ends is `truncated` too; a
   * caller that must accept those keeps reading `text` and ignores this flag.
   */
  truncated: boolean;
  /** The `done`/`error` stop reason, when the stream named one. */
  reason?: string;
  /** The thrown error's message, or the `error` event's `errorMessage`. */
  errorMessage?: string;
  /**
   * `text` is a complete answer: no failure, and no explicit non-`stop`
   * terminal. A stream with no terminal event stays usable (the legacy
   * text-only shape), so callers that must reject those read `truncated`.
   */
  usable: boolean;
}

/** Text carried by a terminal message; one reader with `readMessageText`. */
function textOfMessage(message: unknown): string {
  return readMessageText(message)?.text ?? "";
}

/**
 * Read one stream to its end.
 *
 * Never throws: a stream fault is part of the answer (`failed`), because every
 * caller here treats a failed provider call as a value it must report or skip,
 * not an exception that unwinds the run.
 */
export async function collectStream(stream: ModelStream): Promise<CollectedStream> {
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
        if (!text && event.message) {
          text = textOfMessage(event.message);
          seen.textSeen = text.length > 0;
        }
        continue;
      }
      if (event.type === "error") {
        terminal = true;
        reason = event.reason;
        // A `done` that arrived before this error already reported the spend;
        // only overwrite it when the error carries its own usage.
        if (event.error?.usage !== undefined) usage = event.error.usage;
        const errorMessage = event.error?.errorMessage;
        return {
          text,
          failed: true,
          truncated: false,
          usable: false,
          ...(reason === undefined ? {} : { reason }),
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
      usable: false,
      ...(reason === undefined ? {} : { reason }),
      ...(usage === undefined ? {} : { usage }),
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  // No terminal event: the text is still what the provider sent, so consumers
  // that accept the legacy text-only shape keep it; `truncated` says why.
  if (!terminal) return { text, failed: false, truncated: true, usable: true, ...(usage === undefined ? {} : { usage }) };
  // `done` without a reason is an old, still-successful shape. Only an explicit
  // non-`stop` terminal (a token cut-off, a deferred answer) is a fragment.
  const truncated = reason !== undefined && reason !== "stop";
  return {
    text,
    failed: false,
    truncated,
    usable: !truncated,
    ...(reason === undefined ? {} : { reason }),
    ...(usage === undefined ? {} : { usage }),
  };
}

/**
 * Call a stream factory, then read the stream it returns.
 *
 * The factory is the one thing that can throw *before* there is a stream (a
 * host whose `streamFn` refuses synchronously). Folding it in here keeps every
 * consumer's failure handling in one place instead of a try/catch around each
 * call site.
 */
export async function collectStreamFrom(start: () => ModelStream): Promise<CollectedStream> {
  try {
    return await collectStream(start());
  } catch (error) {
    // `collectStream` never throws, so this is the factory refusing before a
    // stream exists.
    return {
      text: "",
      failed: true,
      truncated: true,
      usable: false,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

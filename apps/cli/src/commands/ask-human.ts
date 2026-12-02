// The terminal half of the "ask a person" port (#775). The kernel names what it
// needs to know and the product copy; this file owns stdin, the TTY check and
// the y/N prompt.
import { humanRequestPrompt, type AskHuman } from "@anysearch-cli/kernel";

/** One terminal-interactivity rule for collision prompts and the agent run. */
export function canAskTerminal(env: NodeJS.ProcessEnv): boolean {
  return Boolean(process.stdin.isTTY) && !env.ANS_NO_INTERACTIVE;
}

// TTY y/N prompt; deny-first default on EOF/error/abort. No timeout — waits for
// input (ponytail: add clock timeout if HITL UX reports stuck prompts).
async function askYesNo(question: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  try {
    const readline = await import("node:readline");
    // Re-check after the await: an abort landing during the import would
    // otherwise have no listener registered when the question starts.
    if (signal?.aborted) return false;
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let onAbort: (() => void) | undefined;
    const answer = await new Promise<string | null>((resolve) => {
      rl.question(question, (text) => resolve(text));
      if (signal) {
        onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }).finally(() => {
      rl.close();
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    });
    return answer === null ? false : /^y(es)?$/i.test(answer.trim());
  } catch {
    return false;
  }
}

/**
 * The CLI's `AskHuman`. No TTY means no adapter at all, so the kernel treats
 * the run as headless (trust unavailable, URL queued for `ans hitl review`).
 * If the TTY disappears mid-run, the per-request re-check still refuses.
 */
export function terminalAskHuman(env: NodeJS.ProcessEnv): AskHuman | undefined {
  if (!canAskTerminal(env)) return undefined;
  return async (request, signal) => {
    if (!process.stdin.isTTY) return "cannot-ask";
    return (await askYesNo(humanRequestPrompt(request), signal)) ? "yes" : "no";
  };
}

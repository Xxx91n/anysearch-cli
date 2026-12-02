// The terminal half of the "ask a person" port (#775). The kernel names what it
// needs to know and the product copy; this file owns stdin, the TTY check and
// the y/N prompt.
import type { Readable, Writable } from "node:stream";
import { humanRequestPrompt, type AskHuman } from "@anysearch-cli/kernel";
import { readAnswer } from "./chat-collision";

type TerminalInput = Readable & { isTTY?: boolean };

export interface HumanTerminal {
  input?: TerminalInput;
  output?: Writable;
}

/** One terminal-interactivity rule for collision prompts and the agent run. */
export function canAskTerminal(env: NodeJS.ProcessEnv, input: TerminalInput = process.stdin): boolean {
  return Boolean(input.isTTY) && !env.ANS_NO_INTERACTIVE;
}

/**
 * The CLI's `AskHuman`. No TTY means no adapter at all, so the kernel treats
 * the run as headless (trust unavailable, URL queued for `ans hitl review`).
 * If the TTY disappears mid-run, the per-request re-check returns `cannot-ask`.
 */
export function terminalAskHuman(env: NodeJS.ProcessEnv, terminal: HumanTerminal = {}): AskHuman | undefined {
  const input = terminal.input ?? process.stdin;
  const output = terminal.output ?? process.stderr;
  if (!canAskTerminal(env, input)) return undefined;
  return async (request, signal) => {
    if (!input.isTTY) return "cannot-ask";
    const answer = await readAnswer(humanRequestPrompt(request), input, output, signal);
    return /^y(es)?$/i.test(answer.trim()) ? "yes" : "no";
  };
}

// 终端上的“问人”实现。kernel 只说问什么、显示什么文案，
// 这里负责 stdin、TTY 判断和 y/N 读取。
import type { Readable, Writable } from "node:stream";
import { humanRequestPrompt, type AskHuman } from "@anysearch-cli/kernel";
import { readAnswer } from "./chat-collision";

type TerminalInput = Readable & { isTTY?: boolean };

export interface HumanTerminal {
  input?: TerminalInput;
  output?: Writable;
}

/** 终端能不能问人：必须是 TTY，且没有显式关掉交互。 */
export function canAskTerminal(env: NodeJS.ProcessEnv, input: TerminalInput): boolean {
  const disabled = env.ANS_NO_INTERACTIVE === "1" || env.ANS_NO_INTERACTIVE === "true";
  return Boolean(input.isTTY) && !disabled;
}

/**
 * 没有 TTY 或 ANS_NO_INTERACTIVE 被置位就不给 adapter，kernel 走无人可问的路径。
 * 如果 TTY 在运行中消失，每次提问前会再检查一次，返回 cannot-ask。
 */
export function terminalAskHuman(env: NodeJS.ProcessEnv, terminal: HumanTerminal = {}): AskHuman | undefined {
  const input = terminal.input ?? process.stdin;
  const output = terminal.output ?? process.stderr;
  if (!canAskTerminal(env, input)) return undefined;
  return async (request, signal) => {
    if (!input.isTTY) return "cannot-ask";
    const answer = await readAnswer(humanRequestPrompt(request), input, output, signal);
    if (answer === undefined) return "cannot-ask";
    return /^y(es)?$/i.test(answer.trim()) ? "yes" : "no";
  };
}

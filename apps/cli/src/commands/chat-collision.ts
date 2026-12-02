import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ChatCollisionChoice } from "@anysearch-cli/kernel";

interface CollisionTerminal {
  input?: Readable;
  output?: Writable;
  ask?: (question: string) => Promise<string>;
  newHandle?: () => string;
}

/** The host decides whether a person can answer; the attempt owns the lease. */
export async function chooseChatCollision(
  sessionId: string,
  interactive: boolean,
  terminal: CollisionTerminal = {},
): Promise<ChatCollisionChoice> {
  if (!interactive) return "stop";
  const question = "这段会话正在别处运行（" + sessionId + "）。[1/fork] 另开一份接着聊，[2/wait] 等它跑完；直接回车不动：";
  let answer: string | undefined;
  try {
    answer = await (terminal.ask ? terminal.ask(question) : readAnswer(question, terminal.input ?? process.stdin, terminal.output ?? process.stderr));
  } catch { return "stop"; }
  switch ((answer ?? "").trim().toLowerCase()) {
    case "1": case "f": case "fork": return { fork: (terminal.newHandle ?? randomUUID)() };
    case "2": case "w": case "wait": return "wait";
    default: return "stop";
  }
}

export function readAnswer(
  question: string,
  input: Readable,
  output: Writable,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const rl = createInterface({ input, output, terminal: false });
    let settled = false;
    const finish = (answer?: string) => {
      if (settled) return;
      settled = true;
      input.removeListener("error", onError);
      rl.removeListener("line", onLine);
      rl.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      rl.close();
      resolve(answer);
    };
    const onLine = (line: string) => finish(line);
    const onClose = () => finish();
    const onError = () => finish();
    const onAbort = () => finish();
    rl.once("line", onLine);
    rl.once("close", onClose);
    input.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (input.readableEnded || input.destroyed) {
      finish();
      return;
    }
    output.write(question);
  });
}

// #132 acceptance — ans_chat's explicit session handle.
//
// The mental model under test (MCP 2026-07-28 / SEP-2567): a session id is a
// resumable checkpoint key inside the store, threaded by the client as an
// ordinary tool argument. It is NOT a transport session and NOT a hidden
// process-wide singleton.
//
// Covered here: the answer's shape (the handle is structured AND model-visible)
// and the continuation verdict. The registration decision tree itself — minting,
// ensure-before-reuse, the fail-open faults, the real-store round trip — moved
// to packages/kernel/test/chat-session-register.test.ts beside the code that
// runs it (#769).
//
// Test setup: no store, no LLM, no network. No test framework (repo convention).

import {
  buildAnsChatResult,
  classifyContinuation,
  resetAnsChatSessionWarnings,
} from "../src/ans-chat-session.js";

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error("FAIL: " + msg);
  }
}

function engineWith(
  store: unknown,
  config?: CompositionResult["config"],
  ledger?: CompositionResult["ledger"],
): CompositionResult {
  return {
    retriever: {},
    store,
    observation: {},
    ...(config ? { config } : {}),
    ...(ledger ? { ledger } : {}),
  } as unknown as CompositionResult;
}

async function main() {
  resetAnsChatSessionWarnings();

  // ---- 1b. result shape: handle is structured AND model-visible ----
  {
    const noHandle = buildAnsChatResult("hello");
    assert(
      noHandle.content.length === 1 && noHandle.content[0].text === "hello",
      "result: single-shot keeps one text block",
    );
    assert(noHandle.structuredContent === undefined, "result: single-shot carries no handle");

    const withHandle = buildAnsChatResult("hello", "mcp-mint-0001");
    assert(withHandle.content.length === 2, "result: handle adds a second text block");
    assert(withHandle.content[0].text === "hello", "result: answer block is untouched");
    const parsed = JSON.parse(withHandle.content[1].text);
    assert(parsed.sessionId === "mcp-mint-0001", "result: trailing block carries the handle");
    assert(
      withHandle.structuredContent?.sessionId === "mcp-mint-0001",
      "result: structuredContent carries the same handle",
    );

    const notice = "上一轮没正常结束。";
    const recovered = buildAnsChatResult("hello", "mcp-mint-0001", undefined, notice);
    assert(recovered.content[0].text === notice + "\n\nhello", "result: recovery comes before the answer");
    assert(recovered.content.at(-1)?.text === withHandle.content[1].text, "result: recovery keeps the handle last");
    assert(recovered.structuredContent?.recoveryNotice === notice, "result: recovery is also available to structured clients");

    const empty = buildAnsChatResult("");
    assert(empty.content[0].text === "ans_chat: no response", "result: empty output keeps the fallback copy");
  }

  // ---------- 续聊的判定：没有记录和非没有记录是两件事 ----------
  // 「看不出有什么」如果被当成「没有记录」，一个还没登记的句柄就会在空内存里回答，
  // 而磁盘上其实有它的记录。这几种输入必须给出不同的答案。
  {
    // 明确没有记录：允许新起一段。
    const fresh = classifyContinuation({ verdict: { ok: false, problem: "missing", message: "没有这段会话的对话记录" } }, false);
    assert(fresh.mustResume === false && !fresh.block,
      "no record: a fresh conversation is allowed");

    // 目录读不出来：不能当成没有记录。
    const unreadableDir = classifyContinuation(
      { verdict: { ok: false, problem: "unreadable", message: "会话记录目录读不出来" } }, false);
    assert(!!unreadableDir.block,
      "unreadable directory must not silently start a fresh conversation (got " + JSON.stringify(unreadableDir) + ")");
    assert(unreadableDir.block!.includes("本次没有发送问题"),
      "the refusal says nothing was sent");

    // 同一句柄有多份记录：一样不算没有记录。
    const dup = classifyContinuation(
      { verdict: { ok: false, problem: "ambiguous", message: "同一个会话有多份对话记录，要人工核对是哪一份" } }, false);
    assert(!!dup.block, "an ambiguous handle must not start fresh");

    // 坏记录但有路径：交给运行时在锁内再判，不在这里拦。
    const damaged = classifyContinuation(
      { path: "C:/sessions/x_ans-1.jsonl", verdict: { ok: false, problem: "bad-line", message: "第 3 行坏了" } }, false);
    assert(damaged.mustResume === true && !damaged.block,
      "a damaged record with a path is a continuation, judged again under the run lock");

    // 健康记录：续聊。
    const healthy = classifyContinuation({ path: "C:/sessions/x_ans-1.jsonl", verdict: { ok: true } }, false);
    assert(healthy.mustResume === true && !healthy.block, "a healthy record resumes");

    // 没有句柄可查，但库里有登记：仍然是续聊。
    const tracked = classifyContinuation(undefined, true);
    assert(tracked.mustResume === true && !tracked.block, "a tracked chat resumes even with no record lookup");

    // 既没登记也没记录：新对话。
    const untracked = classifyContinuation(undefined, false);
    assert(untracked.mustResume === false && !untracked.block, "no handle, no row: a new conversation");
  }

  console.log("--- ans_chat session tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

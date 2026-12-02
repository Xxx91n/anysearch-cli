import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { canAskTerminal, terminalAskHuman } from "../src/commands/ask-human";

function terminal(isTTY: boolean) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = isTTY;
  return { input, output: new PassThrough() };
}

test("没有终端就不给 adapter，kernel 走无人可问的路径", () => {
  const t = terminal(false);
  assert.equal(canAskTerminal({}, t.input), false);
  assert.equal(terminalAskHuman({}, t), undefined);
  assert.equal(canAskTerminal({ ANS_NO_INTERACTIVE: "1" }, terminal(true).input), false);
  assert.equal(canAskTerminal({ ANS_NO_INTERACTIVE: "0" }, terminal(true).input), true);
  assert.equal(terminalAskHuman({ ANS_NO_INTERACTIVE: "1" }, terminal(true)), undefined);
});

test("y 是 yes，n / 空行是 no，EOF / abort 是 cannot-ask", async () => {
  for (const [typed, expected] of [["y\n", "yes"], ["Y\n", "yes"], ["yes\n", "yes"], ["n\n", "no"], ["N\n", "no"], ["no\n", "no"], ["\n", "no"]] as const) {
    const t = terminal(true);
    const human = terminalAskHuman({}, t)!;
    const answer = human({ kind: "url-once", url: "https://example.com/a" });
    t.input.end(typed);
    assert.equal(await answer, expected);
  }

  const eof = terminal(true);
  const eofAnswer = terminalAskHuman({}, eof)!({ kind: "url-once", url: "https://example.com/b" });
  eof.input.end();
  assert.equal(await eofAnswer, "cannot-ask");

  const aborted = terminal(true);
  const controller = new AbortController();
  const abortedAnswer = terminalAskHuman({}, aborted)!(
    { kind: "url-once", url: "https://example.com/c" },
    controller.signal,
  );
  controller.abort();
  assert.equal(await abortedAnswer, "cannot-ask");
});

test("TTY 中途消失时明确回 cannot-ask，而不是假装用户拒绝", async () => {
  const t = terminal(true);
  const human = terminalAskHuman({}, t)!;
  t.input.isTTY = false;
  assert.equal(await human({ kind: "url-once", url: "https://example.com/d" }), "cannot-ask");
});

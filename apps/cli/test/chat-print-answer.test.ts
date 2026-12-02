// `ans chat -p`'s two judgments (#769): what a finished turn prints, and what a
// turn that could not be wired says. Both are read by scripts, so a silent
// success is exactly what they exist to prevent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { scriptedPrintAnswer, sessionUnavailableSentence } from "../src/commands/chat.js";

test("-p prints the answer, then its sources", () => {
  const printed = scriptedPrintAnswer({
    answer: "hello\n",
    sources: ["https://a.example", "https://b.example"],
  });
  assert.equal(printed.missing, false);
  assert.equal(printed.text, "hello\n\n来源\n- https://a.example\n- https://b.example\n");
});

test("a whitespace-only answer is no answer, never a silent success", () => {
  const printed = scriptedPrintAnswer({ answer: "   \n" });
  assert.equal(printed.missing, true);
  assert.equal(printed.text, "");
});

test("an empty answer is no answer", () => {
  assert.equal(scriptedPrintAnswer({ answer: "" }).missing, true);
});

test("a resume that could not be wired says so", () => {
  assert.equal(sessionUnavailableSentence("resume"), "会话恢复失败，本次没有发送问题。\n");
});

test("a record that could not be saved says so", () => {
  assert.equal(sessionUnavailableSentence("save"), "无法保存这段会话，本次没有发送问题。\n");
});

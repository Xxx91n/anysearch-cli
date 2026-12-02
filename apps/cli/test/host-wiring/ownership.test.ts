// 归属三态判定测试：键名只是槽位，算谁的看内容里的 command。
//   ours  = 认得出的命令都是本工具的
//   mixed = 有的认得出、有的不认
//   none  = 一个都认不出（别人的实现、没有 command、包名只写在 args 里）

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyOwnership } from "../../src/host-wiring/ownership.js";

test("MCP 条目：command 是本工具的 bin → ours", () => {
  assert.equal(classifyOwnership({ command: "ans-mcp", args: [], env: {} }), "ours");
  assert.equal(classifyOwnership({ command: "ans-hook-claude", timeout: 5 }), "ours");
  // command 里直接带包路径（CodeBuddy 文档形态）也认。
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli/mcp" }), "ours");
});

test("别人的实现、没有 command、包名只写在 args 里 → none", () => {
  assert.equal(classifyOwnership({ command: "some-other-anysearch-server" }), "none");
  assert.equal(classifyOwnership({ url: "https://example.com/mcp" }), "none");
  // 明确定死：command 是 npx、包名在 args 里，认不出——按 args 认会误删别人提到 anysearch 的条目。
  assert.equal(classifyOwnership({ command: "npx", args: ["-y", "@anysearch-cli/mcp"] }), "none");
});

test("antigravity 命名钩子多走两层：全部是我们的 → ours", () => {
  assert.equal(classifyOwnership({
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse" }] }],
    Stop: [{ type: "command", command: "ans-hook-antigravity Stop" }],
  }), "ours");
});

test("antigravity 命名钩子：夹着别人的命令 → mixed", () => {
  assert.equal(classifyOwnership({
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse" }] }],
    Stop: [{ type: "command", command: "their-cleanup" }],
  }), "mixed");
});

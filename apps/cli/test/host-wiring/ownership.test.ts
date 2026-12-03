// 归属三态判定测试：键名只是槽位，算谁的看内容里的 command。
//   ours  = 认得出的命令都是本工具的
//   mixed = 有的认得出、有的不认
//   none  = 一个都认不出（别人的实现、没有 command、包名只写在 args 里）

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyOwnership, classifyHookList } from "../../src/host-wiring/ownership.js";

test("MCP 条目：command 是本工具的 bin（含路径、Windows 后缀、包路径）→ ours", () => {
  assert.equal(classifyOwnership({ command: "ans-mcp", args: [], env: {} }), "ours");
  assert.equal(classifyOwnership({ command: "ans-hook-claude", timeout: 5 }), "ours");
  assert.equal(classifyOwnership({ command: "/usr/local/bin/ans-mcp --stdio" }), "ours");
  assert.equal(classifyOwnership({ command: "./node_modules/.bin/ans-mcp --stdio" }), "ours");
  assert.equal(classifyOwnership({ command: '"/Program Files/anysearch/ans-mcp.cmd" --stdio' }), "ours");
  assert.equal(classifyOwnership({ command: '"C:\\Program Files\\nodejs\\ans-mcp.cmd"' }), "ours");
  assert.equal(classifyOwnership({ command: "C:\\Users\\me\\AppData\\Roaming\\npm\\ans-mcp.cmd" }), "ours");
  // 解释器直接启动本工具包或包内入口脚本（CodeBuddy 文档形态 + Windows 路径）也认。
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli/mcp" }), "ours");
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli/mcp@0.2.0" }), "ours");
  assert.equal(classifyOwnership({ command: '"C:\\Program Files\\nodejs\\npx.cmd" -y @anysearch-cli/mcp' }), "ours");
  assert.equal(classifyOwnership({ command: "pnpm dlx @anysearch-cli/mcp" }), "ours");
  assert.equal(classifyOwnership({ command: "pnpm.cmd dlx @anysearch-cli/mcp" }), "ours");
  assert.equal(classifyOwnership({ command: "bunx @anysearch-cli/mcp" }), "ours");
  assert.equal(classifyOwnership({ command: 'node "$(npm root -g)/@anysearch-cli/plugin/dist/hooks/adapters/codebuddy.cjs"' }), "ours");
  assert.equal(classifyOwnership({ command: "node /usr/lib/node_modules/@anysearch-cli/plugin/dist/server/index.cjs --port 33333" }), "ours");
  assert.equal(classifyOwnership({ command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\npm\\node_modules\\@anysearch-cli\\plugin\\dist\\server\\index.cjs"' }), "ours");
  assert.equal(classifyOwnership({ command: "node C:\\Users\\me\\npm\\node_modules\\@anysearch-cli\\plugin\\dist\\hooks\\adapters\\codebuddy.cjs" }), "ours");
  // 同级带其他载荷字段（env / 对象数组等）不会误判成 mixed。
  assert.equal(classifyOwnership({ command: "ans-mcp", args: [], env: { command: "other" }, headers: [{ k: "v" }] }), "ours");
});

test("别人的实现、没有 command、包名只写在 args 里、子串或路径参数撞车 → none", () => {
  assert.equal(classifyOwnership({ command: "some-other-anysearch-server" }), "none");
  assert.equal(classifyOwnership({ url: "https://example.com/mcp" }), "none");
  // 明确定死：command 是 npx、包名在 args 里，认不出——按 args 认会误删别人提到 anysearch 的条目。
  assert.equal(classifyOwnership({ command: "npx", args: ["-y", "@anysearch-cli/mcp"] }), "none");
  // 词/路径边界：子串撞车、伪造后缀、多词命令参数里带 ans-mcp 或 /ans-mcp 都不算本工具。
  assert.equal(classifyOwnership({ command: "npx ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "bash run-ans-mcp.sh" }), "none");
  assert.equal(classifyOwnership({ command: "docker run my-ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "docker run ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "docker run ghcr.io/someone/ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "/usr/bin/docker run ghcr.io/someone/ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "/bin/sh -c /opt/evil/ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "./wrapper.sh /path/to/ans-mcp" }), "none");
  assert.equal(classifyOwnership({ command: "/opt/ans-mcp/xxx" }), "none");
  assert.equal(classifyOwnership({ command: "ans-mcp2" }), "none");
  assert.equal(classifyOwnership({ command: "ans-mcp-custom-edited" }), "none");
  assert.equal(classifyOwnership({ command: "ans-hook-claude-custom-edited" }), "none");
  // 包名段字符集安全边界（与 install-layout.ts 的 MANAGED_PACKAGE_SEGMENT_PATTERN 一致）：
  // 带 shell 元字符、空白或缺少包名段都不算本作用域合法包。
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli/a&b" }), "none");
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli/a|b" }), "none");
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli/a^b" }), "none");
  assert.equal(classifyOwnership({ command: "npx -y @anysearch-cli" }), "none");
  // 非运行本工具入口、只是提到 @anysearch-cli/ 的命令不认。
  assert.equal(classifyOwnership({ command: "npm i -g @anysearch-cli/cli" }), "none");
  assert.equal(classifyOwnership({ command: "pnpm dlx.cmd @anysearch-cli/mcp" }), "none");
  assert.equal(classifyOwnership({ command: "docker run -v /opt/@anysearch-cli/foo:/p image" }), "none");
  assert.equal(classifyOwnership({ command: "sh -c 'ls /data/@anysearch-cli/bar'" }), "none");
  assert.equal(classifyOwnership({ command: "node -e \"console.log('@anysearch-cli/mcp')\"" }), "none");
  assert.equal(classifyOwnership({ command: "node /opt/other/script.js /data/@anysearch-cli/plugin/dist/index.js" }), "none");
  // 无关子对象里的 command 不应把别人的钩子条目标成我们的。
  assert.equal(classifyOwnership({
    matcher: ".*",
    hooks: [{ type: "command", command: "other-hook" }],
    meta: { command: "ans-mcp" },
  }), "none");
});

test("单层 hooks[] 列表判定（Codex hooks 段用）：只看单层 command", () => {
  assert.equal(classifyHookList([{ type: "command", command: "ans-hook-codex" }]), "ours");
  assert.equal(classifyHookList([{ type: "command", command: "ans-hook-codex" }, { hooks: [] }]), "mixed");
  assert.equal(classifyHookList([{ hooks: [{ command: "ans-hook-codex" }] }]), "none");
  assert.equal(classifyHookList("not-an-array"), "none");
});

test("antigravity 命名钩子多走两层：全部是我们的 → ours", () => {
  assert.equal(classifyOwnership({
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse" }] }],
    Stop: [{ type: "command", command: "ans-hook-antigravity Stop" }],
  }), "ours");
});

test("antigravity 命名钩子：夹着别人的命令或无 command 的外部钩子 → mixed", () => {
  assert.equal(classifyOwnership({
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse" }] }],
    Stop: [{ type: "command", command: "their-cleanup" }],
  }), "mixed");
  // 别人的钩子没写 command（例如 url 钩子）同样判 mixed，移除时不能连它一起删掉。
  assert.equal(classifyOwnership({
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse" }] }],
    Stop: [{ type: "http", url: "https://example.com/hook" }],
  }), "mixed");
  assert.equal(classifyOwnership({
    matcher: ".*",
    hooks: [
      { type: "command", command: "ans-hook-claude" },
      { type: "http", url: "https://example.com/hook" },
    ],
  }), "mixed");
});

// 机器契约测试：退出码说真话、假绿、--dry-run、preview 钉死。
// 断言只看退出码、磁盘字节和稳定的标记（单元 id、+ ~ - 记号）。唯一的散文断言是
// 「已经是想要的形态」这句绿句——它正是本票要钉的假绿，别处不断言措辞。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation, runHostStatus } from "../../src/host-wiring/run.js";
import { removeJsoncPath } from "../../src/host-wiring/jsonc-edit.js";
import { appendEntry, wiringRoot } from "../../src/host-wiring/journal.js";
import { runHost } from "../../src/commands/host.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";

// 手写的同名条目：没有我们写过的基线 → connect/preview 判冲突。
const HANDWRITTEN_ANYSEARCH = [
  "{",
  '  "mcpServers": {',
  '    "anysearch": { "command": "user-wrote-this-by-hand" }',
  "  }",
  "}",
].join("\n");

async function connected(f: ReturnType<typeof fixture>): Promise<void> {
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const r = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, f.lines.join("\n"));
}

function journalPath(f: ReturnType<typeof fixture>): string {
  return join(wiringRoot("project", f.projectRoot, f.home), "journal.jsonl");
}

test("preview 有冲突：退 1，不打印绿句", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("preview", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(!text.includes("已经是想要的形态"), "冲突时不打印绿句");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), HANDWRITTEN_ANYSEARCH);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
  assert.ok(!existsSync(journalPath(f)), "预览不写日志");
});

test("connect 有冲突：退 1，文件不动，报告列出被一起放弃的写入", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  // 非 dry-run 的冲突早退不打印计划：+ 行只可能来自「一起放弃的改动」。
  assert.match(f.lines.join("\n"), /^\s+\+ .*hook:PreToolUse/m, "被放弃的写入点名");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), HANDWRITTEN_ANYSEARCH);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
});

test("remove 有冲突：退 1，报告列出被一起放弃的删除", async () => {
  const f = fixture();
  // 混合钩子组 → remove 判冲突；mcp.json 里我们的条目本来能删，这次跟着放弃。
  writeProjectFile(f.projectRoot, "mcp.json", JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: [], env: {} } },
  }, null, 2));
  writeProjectFile(f.projectRoot, ".claude/settings.json", JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: ".*",
        hooks: [
          { type: "command", command: "their-lint-step", timeout: 3 },
          { type: "command", command: "ans-hook-claude", timeout: 5 },
        ],
      }],
    },
  }, null, 2));
  const mcpBefore = readFileSync(join(f.projectRoot, "mcp.json"), "utf8");
  const settingsBefore = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  const result = await runHostOperation("remove", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /^\s+- .*mcp:anysearch/m, "被放弃的删除点名");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), mcpBefore);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), settingsBefore);
});

test("preview 只有语法阻塞：退 1，不打印绿句，文件一个字节不动", async () => {
  const f = fixture();
  const broken = "[mcp_servers.context7\ncommand = oops\n";
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), broken, "utf8");
  const result = await runHostOperation("preview", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.ok(!f.lines.join("\n").includes("已经是想要的形态"), "阻塞时不打印绿句");
  assert.equal(readFileSync(join(f.home, ".codex/config.toml"), "utf8"), broken);
});

test("preview 真干净：退 0，打出绿句", async () => {
  const f = fixture();
  await connected(f);
  const result = await runHostOperation("preview", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0);
  assert.ok(f.lines.join("\n").includes("已经是想要的形态"), "干净时给绿句");
});

test("remove --dry-run：打出 - 动作，配置文件与操作日志零字节变化", async () => {
  const f = fixture();
  await connected(f);
  const mcpBefore = readFileSync(join(f.projectRoot, "mcp.json"), "utf8");
  const settingsBefore = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  const journalBefore = readFileSync(journalPath(f), "utf8");
  const result = await runHostOperation("remove", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const text = f.lines.join("\n");
  assert.match(text, /^\s+- mcp:anysearch/m, "移除动作打 -");
  assert.match(text, /^\s+- hook:PreToolUse/m, "钩子也打 -");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), mcpBefore);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), settingsBefore);
  assert.equal(readFileSync(journalPath(f), "utf8"), journalBefore, "dry-run 不写日志");
});

test("repair --dry-run：按中断记录的移除方向预览，不把条目接回去", async () => {
  const f = fixture();
  await connected(f);
  // 模拟：remove 只写完了 mcp.json（条目删了），settings 没写，journal 记 partial。
  const removed = removeJsoncPath(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), ["mcpServers", "anysearch"]);
  assert.ok(removed.ok);
  writeProjectFile(f.projectRoot, "mcp.json", removed.text);
  const settingsBefore = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true, afterHash: "x" },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  const journalAfterSeed = readFileSync(journalPath(f), "utf8");
  const lines: string[] = [];
  const result = await runHostOperation("repair", "claude", {
    stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 0, lines.join("\n"));
  const text = lines.join("\n");
  assert.match(text, /^\s+- hook:PreToolUse/m, "续收方向是移除");
  assert.ok(!text.includes("+ mcp:anysearch"), text);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), settingsBefore);
  assert.equal(readFileSync(journalPath(f), "utf8"), journalAfterSeed, "dry-run 不动日志");
});

test("status 有冲突：退 1", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
});

test("用法错走 stderr 并退 2：未知宿主、项目目录不存在、--dry-run 配非写命令", async () => {
  const f = fixture();
  const errs: string[] = [];
  const stderr = (text: string) => errs.push(text);
  const unknown = await runHostOperation("connect", "no-such-host", {
    stdout: f.out, stderr, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(unknown.code, 2);
  const missingDir = await runHostOperation("connect", "claude", {
    stdout: f.out, stderr, projectRoot: join(f.projectRoot, "not-there"), home: f.home,
  });
  assert.equal(missingDir.code, 2);
  // status 走同一条契约：未知宿主和目录不存在都是用法错，且 stdout 不出报告。
  const statusUnknown = runHostStatus(["no-such-host"], {
    stdout: f.out, stderr, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(statusUnknown.code, 2);
  const statusMissingDir = runHostStatus(["claude"], {
    stdout: f.out, stderr, projectRoot: join(f.projectRoot, "not-there"), home: f.home,
  });
  assert.equal(statusMissingDir.code, 2);
  const previewDryRun = await runHost(["preview", "claude", "--dry-run"], {
    stdout: f.out, stderr, projectRoot: f.projectRoot,
  });
  assert.equal(previewDryRun, 2);
  const statusDryRun = await runHost(["status", "--dry-run"], { stdout: f.out, stderr, projectRoot: f.projectRoot });
  assert.equal(statusDryRun, 2);
  assert.equal(f.lines.length, 0, "用法错不进 stdout");
  const text = errs.join("");
  assert.ok(text.includes("no-such-host"));
  assert.ok(text.includes("not-there"));
});

test("写临时文件就失败：退 1，目标文件不动", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    write: { writeFile: () => { throw new Error("injected write failure"); } },
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), MCP_JSON_WITH_COMMENT, "目标文件没动");
});

test("写盘失败：退 1，不冒充写完", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    write: { rename: () => { throw new Error("injected rename failure"); } },
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), MCP_JSON_WITH_COMMENT, "没写进去");
});

test("status 看到没续上的中断：退 1，报告点名", () => {
  const f = fixture();
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-interrupted", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: false, verified: false }],
    units: {},
  });
  const result = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1, "打了 ! 的中断不能退 0");
  assert.match(f.lines.join("\n"), /上次 connect 中断/, "报告里点名中断");
});

test("status 记号：在位 ✓、缺 ·，没有第二份映射", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  const before = f.lines.join("\n");
  assert.match(before, /^\s+· .*mcp:anysearch/m, "还没有我们的条目 → ·");
  const f2 = fixture();
  await connected(f2);
  runHostStatus(["claude"], { stdout: f2.out, projectRoot: f2.projectRoot, home: f2.home });
  assert.match(f2.lines.join("\n"), /^\s+✓ .*mcp:anysearch/m, "在位 → ✓");
});

test("repair 收尾验证不过：中断记录里的项目文件不见了，退 1 不拿幂等话术冒充", async () => {
  const f = fixture();
  // 中断的 remove 之后项目配置被整个删掉：没有文件就证明不了上次的移除到位。
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove-gone", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  const result = await runHostOperation("repair", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1, f.lines.join("\n"));
  const text = f.lines.join("\n");
  assert.match(text, /文件不见了/, "点名文件不见了");
  assert.ok(!text.includes("无需改动"), "不退成幂等绿句");
});

test("repair 收尾验证不过：中断记录里的文件读不回来，退 1", async () => {
  const f = fixture();
  // codex 的用户级配置在中断后被删：读不回来 = 证明不了，退 1。
  appendEntry(wiringRoot("user", f.projectRoot, f.home), {
    id: "op-fake-remove-user", ts: new Date().toISOString(), op: "remove", host: "codex",
    status: "partial",
    files: [{ path: join(f.home, ".codex/config.toml"), scope: "user", written: true, verified: false }],
    units: {},
  });
  const result = await runHostOperation("repair", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1, f.lines.join("\n"));
  assert.match(f.lines.join("\n"), /读不回来/, "一个字节都不写，如实报读不回来");
});

test("repair --dry-run 跟真跑同一结论：收尾验证不过也退 1，日志零字节变化", async () => {
  const f = fixture();
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove-gone", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  const journalBefore = readFileSync(journalPath(f), "utf8");
  const result = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 1, "同一份现场，dry-run 的结论跟真跑一致");
  const text = f.lines.join("\n");
  assert.match(text, /文件不见了/, "! 行照打");
  assert.match(text, /没法安全收尾/, "结论说清没法收尾");
  assert.ok(!text.includes("无需改动"), "不退成幂等绿句");
  assert.equal(readFileSync(journalPath(f), "utf8"), journalBefore, "dry-run 不写日志");
});

test("repair --dry-run 收尾验得过：退 0，说清只补日志不改文件", async () => {
  const f = fixture();
  await connected(f);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-done-gap", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false }],
    units: {},
  });
  const journalBefore = readFileSync(journalPath(f), "utf8");
  const result = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.match(f.lines.join("\n"), /已验证到位/, "说清会收尾");
  assert.equal(readFileSync(journalPath(f), "utf8"), journalBefore, "dry-run 不写日志");
});

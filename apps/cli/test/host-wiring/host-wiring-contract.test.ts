// 机器契约测试：退出码说真话、假绿、preview 的方向。
// 断言只看退出码、磁盘字节和稳定的标记（单元 id、+ ~ - 记号），不断言散文。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation, runHostStatus } from "../../src/host-wiring/run.js";
import { wiringRoot } from "../../src/host-wiring/journal.js";
import { setRenameSeam } from "../../src/fs-atomic.js";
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

test("preview 有冲突：退 1，不打印绿句，并把一起放弃的写入列出来", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("preview", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(!text.includes("已经是想要的形态"), "冲突时不打印绿句");
  // 整体退出会把 settings.json 的写入一起放弃，报告要点名（不能静默丢）。
  assert.match(text, /^\s+\+ .*hook:PreToolUse/m, "被放弃的写入点名");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), HANDWRITTEN_ANYSEARCH);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
  assert.ok(!existsSync(journalPath(f)), "预览不记账");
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

test("status 有冲突：退 1（今天恒 0）", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
});

test("用法错走 stderr 并退 2：未知宿主、项目目录不存在", async () => {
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
  assert.equal(f.lines.length, 0, "用法错不进 stdout");
  const text = errs.join("");
  assert.ok(text.includes("no-such-host"));
  assert.ok(text.includes("not-there"));
});

test("写盘失败：退 1，不冒充写完", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const restore = setRenameSeam({ rename: () => { throw new Error("injected rename failure"); } });
  try {
    const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
    assert.equal(result.code, 1);
  } finally {
    restore();
  }
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), MCP_JSON_WITH_COMMENT, "没写进去");
});

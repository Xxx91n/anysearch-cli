// 机器契约测试：退出码说真话、假绿、--dry-run、preview 钉死。
// 断言只看退出码、磁盘字节和稳定的标记（单元 id、+ ~ - 记号）。唯一的散文断言是
// 「已经是想要的形态」这句绿句——它正是本票要钉的假绿，别处不断言措辞。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation, runHostStatus } from "./run-without-probes.js";
import { removeJsoncPath } from "../../src/host-wiring/jsonc-edit.js";
import { appendEntry, wiringRoot } from "../../src/host-wiring/journal.js";
import { runHost } from "../../src/commands/host.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";

// 别人的同名条目：内容里认不出本工具 → connect/preview 判冲突。
const HANDWRITTEN_ANYSEARCH = [
  "{",
  '  "mcpServers": {',
  '    "anysearch": { "command": "user-wrote-this-by-hand" }',
  "  }",
  "}",
].join("\n");

async function connected(f: ReturnType<typeof fixture>): Promise<void> {
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const r = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, f.lines.join("\n"));
}

function journalPath(f: ReturnType<typeof fixture>): string {
  return join(wiringRoot("project", f.projectRoot, f.home), "journal.jsonl");
}

test("preview 有冲突：退 1，不打印绿句", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("preview", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(!text.includes("已经是想要的形态"), "冲突时不打印绿句");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), HANDWRITTEN_ANYSEARCH);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
  assert.ok(!existsSync(journalPath(f)), "预览不写日志");
});

test("connect 有冲突：退 1，文件不动，报告列出被一起放弃的写入", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  // 非 dry-run 的冲突早退不打印计划：+ 行只可能来自「一起放弃的改动」。
  assert.match(f.lines.join("\n"), /^\s+\+ .*hook:PreToolUse/m, "被放弃的写入点名");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), HANDWRITTEN_ANYSEARCH);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
});

test("remove 有冲突：退 1，报告列出被一起放弃的删除", async () => {
  const f = fixture();
  // 混合钩子组 → remove 判冲突；.mcp.json 里我们的条目本来能删，这次跟着放弃。
  writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({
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
  const mcpBefore = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  const settingsBefore = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  const result = await runHostOperation("remove", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.match(f.lines.join("\n"), /^\s+- .*mcp:anysearch/m, "被放弃的删除点名");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), mcpBefore);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), settingsBefore);
});

test("preview 只有语法阻塞：退 1，不打印绿句，文件一个字节不动", async () => {
  const f = fixture();
  const broken = "[mcp_servers.context7\ncommand = oops\n";
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), broken, "utf8");
  const result = await runHostOperation("preview", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {} });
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
  const mcpBefore = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  const settingsBefore = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  const journalBefore = readFileSync(journalPath(f), "utf8");
  const result = await runHostOperation("remove", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const text = f.lines.join("\n");
  assert.match(text, /^\s+- mcp:anysearch/m, "移除动作打 -");
  assert.match(text, /^\s+- hook:PreToolUse/m, "钩子也打 -");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), mcpBefore);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), settingsBefore);
  assert.equal(readFileSync(journalPath(f), "utf8"), journalBefore, "dry-run 不写日志");
});

test("repair --dry-run：按中断记录的移除方向预览，不把条目接回去", async () => {
  const f = fixture();
  await connected(f);
  // 模拟：remove 只写完了 .mcp.json（条目删了），settings 没写，journal 记 partial。
  const removed = removeJsoncPath(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), ["mcpServers", "anysearch"]);
  assert.ok(removed.ok);
  writeProjectFile(f.projectRoot, ".mcp.json", removed.text);
  const settingsBefore = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, ".mcp.json"), scope: "project", written: true, verified: true, afterHash: "x" },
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
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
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

test("命令层使用注入的 projectRoot，不偷换成 process.cwd()", async () => {
  const f = fixture();
  const out: string[] = [];
  const code = await runHost(["status", "claude", "--json"], {
    stdout: (text) => out.push(text), stderr: () => {}, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out.join("")).projectRoot, f.projectRoot);
});

test("--live 的非 status 提示不乱推荐 --verify", async () => {
  const errs: string[] = [];
  const opts = { stdout: () => {}, stderr: (text: string) => errs.push(text) };
  assert.equal(await runHost(["remove", "claude", "--live"], opts), 2);
  assert.match(errs.join(""), /--live 只支持 status/);
  assert.ok(!errs.join("").includes("--verify"));
  assert.equal(await runHost(["connect", "claude", "--live"], opts), 2);
  assert.match(errs.join(""), /connect \/ repair 请用 --verify/);
});

test("写临时文件就失败：退 1，目标文件不动", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    write: { writeFile: () => { throw new Error("injected write failure"); } },
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), MCP_JSON_WITH_COMMENT, "目标文件没动");
});

test("写盘失败：退 1，不冒充写完", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    write: { rename: { rename: () => { throw new Error("injected rename failure"); } } },
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), MCP_JSON_WITH_COMMENT, "没写进去");
});

test("status 看到没续上的中断：退 1，报告点名", () => {
  const f = fixture();
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-interrupted", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".mcp.json"), scope: "project", written: false, verified: false }],
    units: {},
  });
  const result = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1, "打了 ! 的中断不能退 0");
  assert.match(f.lines.join("\n"), /上次 connect 中断/, "报告里点名中断");
});

test("status 记号：在位 ✓、缺 ·，没有第二份映射", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  const before = f.lines.join("\n");
  assert.match(before, /^\s+· .*mcp:anysearch/m, "还没有我们的条目 → ·");
  const f2 = fixture();
  await connected(f2);
  runHostStatus(["claude"], { stdout: f2.out, projectRoot: f2.projectRoot, home: f2.home });
  assert.match(f2.lines.join("\n"), /^\s+✓ .*mcp:anysearch/m, "在位 → ✓");
});

test("repair 收尾：中断的 remove 之后项目文件已经不存在 → 算到位，退 0 并收尾", async () => {
  const f = fixture();
  // remove 的目标就是「我们的条目不在」：文件整个没了已经到位，不能反过来报
  // 「证明不了」——否则 repair 每次都退 1，中断记录永远收不掉。
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove-gone", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, ".mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  const result = await runHostOperation("repair", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.match(f.lines.join("\n"), /日志收尾完成/, "收尾成功");
  const last = JSON.parse(readFileSync(journalPath(f), "utf8").trimEnd().split("\n").pop()!);
  assert.equal(last.status, "done", "补了 done 行");
  // status 不再催修复，也不退 1。
  const status = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(status.code, 0);
  assert.ok(!f.lines.join("\n").includes("中断"), "中断已经收掉");
});

test("repair 收尾：中断记录指向的用户级文件已经不在，同样算到位", async () => {
  const f = fixture();
  appendEntry(wiringRoot("user", f.projectRoot, f.home), {
    id: "op-fake-remove-user", ts: new Date().toISOString(), op: "remove", host: "codex",
    status: "partial",
    files: [{ path: join(f.home, ".codex/config.toml"), scope: "user", written: true, verified: false }],
    units: {},
  });
  const result = await runHostOperation("repair", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const last = JSON.parse(readFileSync(join(wiringRoot("user", f.projectRoot, f.home), "journal.jsonl"), "utf8").trimEnd().split("\n").pop()!);
  assert.equal(last.status, "done", "用户级的中断记录也收掉了");
});

test("repair --dry-run 跟真跑同一结论：remove 中断 + 文件已不在，两边都退 0", async () => {
  const f = fixture();
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove-gone", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, ".mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  const journalBefore = readFileSync(journalPath(f), "utf8");
  const dry = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(dry.code, 0, f.lines.join("\n"));
  assert.match(f.lines.join("\n"), /已验证到位/, "dry-run 说清会收尾");
  assert.equal(readFileSync(journalPath(f), "utf8"), journalBefore, "dry-run 不写日志");
  const real = await runHostOperation("repair", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(real.code, 0, "真跑同一个结论");
});

test("preview / connect --dry-run 有没续上的中断：退 1，不打印绿句（跟 status 一个口径）", async () => {
  const f = fixture();
  // 接线本身已经到位（没有要改的条目），只剩上次的中断没续上。
  await connected(f);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-interrupted", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".mcp.json"), scope: "project", written: false, verified: false }],
    units: {},
  });
  const preview = await runHostOperation("preview", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(preview.code, 1, "同一份现场，preview 不能说无需改动");
  const text = f.lines.join("\n");
  assert.match(text, /先跑 ans host repair claude .*收尾/, "点名先收尾");
  assert.ok(!text.includes("无需改动"), "不打印幂等绿句");
  const dry = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(dry.code, 1, "connect --dry-run 同样退 1");
  const status = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(status.code, 1, "status 对同一份现场也是 1");
});

test("status 安装层缺 bin：报告里说清，但不改退出码、也不占 ! 记号", () => {
  const f = fixture();
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const result = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
    assert.equal(result.code, 0, "安装层是环境信息，不改退出码");
    const text = f.lines.join("\n");
    assert.match(text, /未找到：/, "缺 bin 如实报出来");
    assert.ok(!/^\s+! .*未找到/m.test(text), "安装层不占用 ! 记号");
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("repair --dry-run 收尾验得过：退 0，说清只补日志不改文件", async () => {
  const f = fixture();
  await connected(f);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-done-gap", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".mcp.json"), scope: "project", written: true, verified: false }],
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

test("connect 真跑有中断、又没活干：退 1 并让人先跑 repair（跟 dry-run 一个结论）", async () => {
  const f = fixture();
  await connected(f);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-interrupted", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".mcp.json"), scope: "project", written: false, verified: false }],
    units: {},
  });
  const real = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(real.code, 1, f.lines.join("\n"));
  const text = f.lines.join("\n");
  assert.match(text, /先跑 ans host repair claude .*收尾/, "点名先收尾");
  assert.ok(!text.includes("没有需要改动的条目（幂等）"), "不拿幂等话术冒充完成");
});

test("connect 有中断但有活要干：dry-run 和真跑都说会写，两边都退 0，写完中断也清掉", async () => {
  const f = fixture();
  // 空项目 → connect 有 + 要写；同时有一条旧的 connect 中断。
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-interrupted", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, ".mcp.json"), scope: "project", written: false, verified: false }],
    units: {},
  });
  const dry = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(dry.code, 0, f.lines.join("\n"));
  assert.match(f.lines.join("\n"), /会改上面这些/, "dry-run 说会写");
  assert.match(f.lines.join("\n"), /写完会记一条新记录/, "dry-run 说清中断怎么收掉");
  const real = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(real.code, 0, "真跑同一个结论");
  const status = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(status.code, 0, "写完的新记录是 done，中断不再报");
});

test("remove 时文件本来就不存在：退 0，不新建文件", async () => {
  const f = fixture();
  const result = await runHostOperation("remove", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.ok(!existsSync(join(f.projectRoot, ".mcp.json")), "不拿空内容写出一份配置文件");
  assert.ok(!existsSync(join(f.projectRoot, ".claude/settings.json")), "第二个文件也不新建");
});

test("status 里夹一个未知宿主：整份报告不出、退 2（前面攒的 attention 不单独外泄）", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const errs: string[] = [];
  const result = runHostStatus(["claude", "no-such-host"], {
    stdout: f.out, stderr: (t) => errs.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 2);
  assert.equal(f.lines.length, 0, "用法错优先，stdout 一个字都不出");
  assert.ok(errs.join("").includes("no-such-host"));
});

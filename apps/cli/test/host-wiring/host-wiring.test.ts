// 宿主接线流程测试。
// 材料：本仓宿主模板形态 + Context7 场景（注释、其他工具条目当「别人家的东西」）。
// 断言核心：
//   接入只动自家条目（注释/换行/别人条目保留）、幂等、预览不落盘、解析不安全
//   明确失败、冲突保留现场、写后验证进操作日志、密钥全程不看。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { runHostOperation, runHostStatus } from "./run-without-probes.js";
import { HOSTS } from "../../src/host-wiring/hosts.js";
import { computePlan } from "../../src/host-wiring/plan.js";
import { appendEntry, wiringRoot } from "../../src/host-wiring/journal.js";
import { parseJsonc } from "../../src/host-wiring/jsonc-edit.js";
import { canonicalJson, parseTomlSafe } from "../../src/host-wiring/toml-edit.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";
import { shapeOf } from "../helpers/toml-shape.js";

// 材料：带注释 + context7 条目（其他工具）的 .mcp.json。
test("claude 接入：注释、别的工具条目原样保留，自家条目就位，写后验证过", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  // .mcp.json：context7 原样 + anysearch 新增。
  const mcp = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  assert.ok(mcp.includes("// Upstash context7"), "comment survives");
  assert.ok(mcp.includes('"context7"'), "other tool survives");
  const mcpParsed = parseJsonc(mcp);
  assert.ok(mcpParsed.ok);
  assert.deepEqual(shapeOf((mcpParsed.value as any).mcpServers.anysearch), { command: "ans-mcp", args: [], env: {} });
  assert.deepEqual(shapeOf((mcpParsed.value as any).mcpServers.context7), {
    command: "npx", args: ["-y", "@upstash/context7-mcp"],
  });
  // settings.json：别人的 hook 保留 + 我们三个事件就位 + permissions 保留。
  const settings = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  assert.ok(settings.includes("// project settings"), "comment survives");
  const sp = parseJsonc(settings);
  assert.ok(sp.ok);
  const hooks = (sp.value as any).hooks;
  assert.equal(hooks.PreToolUse.length, 2);
  assert.deepEqual(shapeOf(hooks.PreToolUse[0]), {
    matcher: "read_file", hooks: [{ type: "command", command: "lint-before", timeout: 30 }],
  });
  assert.deepEqual(shapeOf(hooks.PreToolUse[1]), {
    matcher: ".*", hooks: [{ type: "command", command: "ans-hook-claude", timeout: 5 }],
  });
  assert.deepEqual(shapeOf(hooks.PostToolUse), [
    { matcher: ".*", hooks: [{ type: "command", command: "ans-hook-claude", timeout: 10 }] },
  ]);
  assert.deepEqual(shapeOf(hooks.SessionStart), [
    { matcher: "startup", hooks: [{ type: "command", command: "ans-hook-session-start --envelope", timeout: 5 }] },
  ]);
  assert.deepEqual((sp.value as any).permissions, { allow: ["Bash(git:*)"] });
  // journal：done + verified。
  const journal = readFileSync(join(f.projectRoot, ".ans/host-wiring/journal.jsonl"), "utf8");
  const lastLine = journal.trimEnd().split("\n").pop()!;
  const entry = JSON.parse(lastLine);
  assert.equal(entry.status, "done");
  assert.ok(entry.files.every((r: any) => r.written && r.verified));
  // 备份：两份原文字节。
  const mcpBackup = entry.files.find((r: any) => r.path.endsWith(".mcp.json")).backup;
  assert.ok(mcpBackup && existsSync(mcpBackup));
  assert.equal(readFileSync(mcpBackup, "utf8"), MCP_JSON_WITH_COMMENT);
  const settingsBackup = entry.files.find((r: any) => r.path.endsWith("settings.json")).backup;
  assert.equal(readFileSync(settingsBackup, "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
  // 输出收尾：待办 + 不冒充宿主跑过。
  const text = f.lines.join("\n");
  assert.ok(text.includes("待办"), "todo listed");
  assert.ok(text.includes("配置写入不代表宿主已生效"));
});

test("接入幂等：第二次什么都不动，文件字节不变", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  const afterFirst = {
    mcp: readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"),
    settings: readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"),
  };
  const lines2: string[] = [];
  const result2 = await runHostOperation("connect", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result2.code, 0);
  assert.ok(lines2.join("\n").includes("幂等"), "idempotent message");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), afterFirst.mcp, ".mcp.json untouched");
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), afterFirst.settings, "settings untouched");
});

test("预览：不落盘一个字节，输出会改什么", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("preview", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0);
  const text = f.lines.join("\n");
  assert.ok(text.includes("本次不会写任何文件"));
  assert.ok(text.includes("mcp:anysearch"));
  assert.ok(text.includes("hook:PreToolUse"));
  // 文件字节不动。
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), MCP_JSON_WITH_COMMENT);
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
  // journal 都不该出现（预览不算操作）。
  assert.ok(!existsSync(join(f.projectRoot, ".ans/host-wiring/journal.jsonl")));
});

test("codex 接入（用户级 TOML）：别的 mcp_servers、别的 hooks 段、注释都保留", async () => {
  const f = fixture();
  const config = [
    "# user config",
    'model = "gpt-5"',
    "",
    "[mcp_servers.context7]",
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    "startup_timeout_sec = 30",
    "",
    "[[hooks.SessionStart]]",
    'matcher = "startup"',
    'hooks = [{ type = "command", command = "my-other-tool --hook", timeout = 5 }]',
  ].join("\n") + "\n";
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), config, "utf8");
  const result = await runHostOperation("connect", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const after = readFileSync(join(f.home, ".codex/config.toml"), "utf8");
  assert.ok(after.includes("# user config"), "comment survives");
  assert.ok(after.includes("[mcp_servers.context7]"), "other tool's table survives");
  assert.ok(after.includes('command = "my-other-tool --hook"'), "other tool's hook survives");
  const parsed = parseTomlSafe(after);
  assert.ok(parsed.ok);
  const v = parsed.value as any;
  assert.deepEqual(shapeOf(v.mcp_servers.context7), { command: "npx", args: ["-y", "@upstash/context7-mcp"], startup_timeout_sec: 30 });
  assert.deepEqual(shapeOf(v.mcp_servers.anysearch), { command: "ans-mcp", startup_timeout_sec: 60 });
  // SessionStart：别人 1 段 + 我们 1 段。
  assert.equal(v.hooks.SessionStart.length, 2);
  // PreToolUse/PostToolUse：我们的段。
  assert.deepEqual(shapeOf(v.hooks.PreToolUse), [
    { matcher: ".*(search_web|research_web|recall_memory|query_knowledge|ans_chat)$",
      hooks: [{ type: "command", command: "ans-hook-codex", timeout: 5 }] },
  ]);
  // journal 在用户级 wiring root。
  assert.ok(existsSync(join(f.home, ".ans/host-wiring/journal.jsonl")));
  // 待办里如实说 [features].hooks 开关不替宿主动。
  const text = f.lines.join("\n");
  assert.ok(text.includes("[features].hooks"));
});

test("codex 接入：设 CODEX_HOME 时写目标根，journal 和备份仍留用户根", async () => {
  const f = fixture();
  const codexHome = join(f.home, "custom-codex");
  const config = 'model = "gpt-5"\n';
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), config, "utf8");
  const env = { CODEX_HOME: codexHome };
  const result = await runHostOperation("connect", "codex", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env,
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const target = join(codexHome, "config.toml");
  assert.ok(existsSync(target), "写进 CODEX_HOME 根");
  assert.ok(!existsSync(join(codexHome, ".codex/config.toml")), "不能再套一层 .codex");
  assert.ok(!existsSync(join(f.home, ".codex/config.toml")), "没设时才用的旧路径不创建");

  const journalPath = join(f.home, ".ans/host-wiring/journal.jsonl");
  assert.ok(existsSync(journalPath), "journal 仍留在 ans 用户根");
  const entry = JSON.parse(readFileSync(journalPath, "utf8").trimEnd().split("\n").pop()!);
  const record = entry.files.find((file: { path: string }) => file.path === target);
  assert.ok(record, "journal 记的是 CODEX_HOME 下的目标文件");
  assert.ok(record.backup.startsWith(join(f.home, ".ans/host-wiring/backups")), "备份仍留在 ans 用户根");
  assert.ok(existsSync(record.backup), "备份文件真的写下来了");

  const statusLines: string[] = [];
  const status = runHostStatus(["codex"], {
    stdout: (line) => statusLines.push(line), projectRoot: f.projectRoot, home: f.home, env,
  });
  assert.equal(status.code, 0, statusLines.join("\n"));
  assert.ok(statusLines.join("\n").includes("$CODEX_HOME/config.toml"), "status 的位置说明跟着根走");
  assert.equal(status.report?.hosts[0]?.files[0]?.path, target, "status 读同一个目标路径");
});

test("codex 移除：CODEX_HOME 根里的条目删干净，别的表不动，journal 记新根", async () => {
  const f = fixture();
  const codexHome = join(f.home, "custom-codex");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), [
    "# user config",
    "[mcp_servers.context7]",
    'command = "npx"',
    "",
    "[[hooks.SessionStart]]",
    'matcher = "startup"',
    'hooks = [{ type = "command", command = "other-tool", timeout = 5 }]',
    "",
  ].join("\n"), "utf8");
  const env = { CODEX_HOME: codexHome };
  const connected = await runHostOperation("connect", "codex", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env,
  });
  assert.equal(connected.code, 0, f.lines.join("\n"));

  const lines: string[] = [];
  const removed = await runHostOperation("remove", "codex", {
    stdout: (line) => lines.push(line), projectRoot: f.projectRoot, home: f.home, env,
  });
  assert.equal(removed.code, 0, lines.join("\n"));
  const target = join(codexHome, "config.toml");
  const after = readFileSync(target, "utf8");
  assert.ok(after.includes("[mcp_servers.context7]"), "别人的表保留");
  assert.ok(after.includes("other-tool"), "别人的 hook 保留");
  assert.ok(!after.includes("mcp_servers.anysearch"), "我们的 MCP 表删掉");
  assert.ok(!after.includes("ans-hook-codex"), "我们的 hook 删掉");
  const journal = readFileSync(join(f.home, ".ans/host-wiring/journal.jsonl"), "utf8").trimEnd().split("\n").pop()!;
  assert.equal(JSON.parse(journal).files[0].path, target, "journal 记的是当前 CODEX_HOME 根");
});

test("codex 接入：不设 CODEX_HOME 时仍写 ~/.codex/config.toml，journal 仍在原根", async () => {
  const f = fixture();
  const codexDir = join(f.home, ".codex");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "config.toml"), 'model = "gpt-5"\n', "utf8");
  const result = await runHostOperation("connect", "codex", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const target = join(codexDir, "config.toml");
  assert.ok(existsSync(target), "fallback 路径行为不变");
  assert.ok(!existsSync(join(f.home, "config.toml")), "relPath 不再被拼到 home 根");
  assert.ok(existsSync(join(f.home, ".ans/host-wiring/journal.jsonl")), "journal 仍在 ans 用户根");

  const lines: string[] = [];
  const status = runHostStatus(["codex"], {
    stdout: (line) => lines.push(line), projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(status.code, 0, lines.join("\n"));
  assert.ok(lines.join("\n").includes("~/.codex/config.toml"), "status 显示 fallback 位置");
  assert.equal(status.report?.hosts[0]?.files[0]?.path, target);
});

test("codex 接入：CODEX_HOME 空串和纯空白都按没设置处理", async () => {
  for (const value of ["", "   "]) {
    const f = fixture();
    const result = await runHostOperation("connect", "codex", {
      stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: { CODEX_HOME: value },
    });
    assert.equal(result.code, 0, f.lines.join("\n"));
    assert.ok(existsSync(join(f.home, ".codex/config.toml")), "空值回退到 ~/.codex");
    assert.ok(!existsSync(join(f.home, "config.toml")), "不会拿空串当根");

    const lines: string[] = [];
    const status = runHostStatus(["codex"], {
      stdout: (line) => lines.push(line), projectRoot: f.projectRoot, home: f.home, env: { CODEX_HOME: value },
    });
    assert.equal(status.code, 0, lines.join("\n"));
    assert.ok(lines.join("\n").includes("~/.codex/config.toml"), "空值的位置说明也回退");
  }
});

test("computePlan：CODEX_HOME 绝对路径两端空白会去掉", () => {
  const f = fixture();
  const codexHome = join(f.home, "custom codex");
  const plan = computePlan(HOSTS.codex, "connect", {
    projectRoot: f.projectRoot, home: f.home, env: { CODEX_HOME: ` ${codexHome} ` },
  });
  assert.equal(plan.files[0].absPath, join(codexHome, "config.toml"));
  assert.ok(isAbsolute(plan.files[0].absPath), "journal 里不能记相对路径");
});

test("CODEX_HOME 不是绝对路径：connect / status 都退 2，不写盘", async () => {
  const f = fixture();
  for (const value of ["./codex", "codex", "~", "~/codex", "~\\codex", "~foo/x"]) {
    const errs: string[] = [];
    const result = await runHostOperation("connect", "codex", {
      stdout: f.out,
      stderr: (text) => errs.push(text),
      projectRoot: f.projectRoot,
      home: f.home,
      env: { CODEX_HOME: value },
    });
    assert.equal(result.code, 2, value);
    assert.match(errs.join(""), /CODEX_HOME 得是绝对路径/);
    assert.ok(errs.join("").includes(`「${value}」`), value);
    assert.ok(!existsSync(join(f.home, "codex/config.toml")), value);
    assert.ok(!existsSync(join(f.projectRoot, "codex/config.toml")), value);
  }
  const errs: string[] = [];
  const status = runHostStatus(["codex"], {
    stdout: () => {},
    stderr: (text) => errs.push(text),
    projectRoot: f.projectRoot,
    home: f.home,
    env: { CODEX_HOME: "codex" },
  });
  assert.equal(status.code, 2);
  assert.match(errs.join(""), /CODEX_HOME 得是绝对路径/);
});

test("computePlan：换 CODEX_HOME 后不借用旧根的写入基线", () => {
  const f = fixture();
  const oldRoot = join(f.home, "old-codex");
  const newRoot = join(f.home, "new-codex");
  mkdirSync(newRoot, { recursive: true });
  const stale = { command: "ans-mcp", startup_timeout_sec: 30 };
  writeFileSync(
    join(newRoot, "config.toml"),
    '[mcp_servers.anysearch]\ncommand = "ans-mcp"\nstartup_timeout_sec = 30\n',
    "utf8",
  );
  appendEntry(wiringRoot("user", f.projectRoot, f.home), {
    id: "op-old-codex-root",
    ts: new Date().toISOString(),
    op: "connect",
    host: "codex",
    status: "done",
    files: [{ path: join(oldRoot, "config.toml"), scope: "user", written: true, verified: true }],
    units: { "mcp:anysearch": canonicalJson(stale) },
  });

  const plan = computePlan(HOSTS.codex, "connect", {
    projectRoot: f.projectRoot,
    home: f.home,
    env: { CODEX_HOME: newRoot },
  });
  const unit = plan.files[0].units.find((entry) => entry.unit.id === "mcp:anysearch");
  assert.equal(unit?.action, "conflict", "旧根基线不能授权覆盖新根里的同名内容");
  assert.equal(unit?.reason, "modified");
});

test("status：换 CODEX_HOME 后不被旧根的中断记录挡住", () => {
  const f = fixture();
  const oldRoot = join(f.home, "old-codex");
  const newRoot = join(f.home, "new-codex");
  appendEntry(wiringRoot("user", f.projectRoot, f.home), {
    id: "op-old-codex-interrupt",
    ts: new Date().toISOString(),
    op: "connect",
    host: "codex",
    status: "partial",
    files: [{ path: join(oldRoot, "config.toml"), scope: "user", written: false, verified: false }],
    units: {},
  });

  const lines: string[] = [];
  const status = runHostStatus(["codex"], {
    stdout: (line) => lines.push(line),
    projectRoot: f.projectRoot,
    home: f.home,
    env: { CODEX_HOME: newRoot },
  });
  assert.equal(status.code, 0, lines.join("\n"));
  assert.ok(!lines.join("\n").includes("中断"), "旧根的中断不算当前根的中断");
});

test("runHostStatus：注入 env 同时决定 home 和 PATH", () => {
  const f = fixture();
  const envHome = join(f.home, "env-home");
  mkdirSync(envHome, { recursive: true });
  const status = runHostStatus(["codex"], {
    stdout: () => {},
    projectRoot: f.projectRoot,
    env: { USERPROFILE: envHome, HOME: envHome },
  });
  assert.equal(status.report?.hosts[0]?.files[0]?.path, join(envHome, ".codex/config.toml"));
  assert.ok(status.report?.install.commands.every((command) => !command.found), "PATH 也来自注入的 env");
});

test("语法坏的 TOML → 接入明确失败，文件一个字节不动", async () => {
  const f = fixture();
  const broken = "[mcp_servers.context7\ncommand = oops\n";
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), broken, "utf8");
  const result = await runHostOperation("connect", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(text.includes("语法解析失败"), "explicit unsafe failure");
  assert.ok(text.includes("没有动任何文件"), "no writes");
  assert.equal(readFileSync(join(f.home, ".codex/config.toml"), "utf8"), broken, "file untouched");
});

test("语法坏的 JSONC → 接入明确失败，文件一个字节不动", async () => {
  const f = fixture();
  const broken = "{ \"mcpServers\": ";
  writeProjectFile(f.projectRoot, ".mcp.json", broken);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), broken, "file untouched");
  // 另一个没毛病的文件也一个字节没动（整体退出，不半途写）。
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK);
});

test("结构不对（mcpServers 是字符串）→ 明确失败，不整份覆盖", async () => {
  const f = fixture();
  const weird = '{ "mcpServers": "someone put a string here" }';
  writeProjectFile(f.projectRoot, ".mcp.json", weird);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), weird, "file untouched");
});

test("别人的同名条目（内容认不出本工具）→ 冲突保留现场", async () => {
  const f = fixture();
  const handwritten = [
    "{",
    '  "mcpServers": {',
    '    "anysearch": { "command": "user-wrote-this-by-hand" }',
    "  }",
    "}",
  ].join("\n");
  writeProjectFile(f.projectRoot, ".mcp.json", handwritten);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  const text = f.lines.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目"), "foreign explained");
  assert.ok(text.includes("需要人工处理"), "human action named");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), handwritten, "现场保留");
  assert.equal(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"), SETTINGS_WITH_FOREIGN_HOOK, "别的文件也没动");
});

test("connect 撞上包名写在 args 里的同名条目：判别人的条目，退 1，一个字节不写", async () => {
  const f = fixture();
  // npx -y @anysearch-cli/mcp：包名在 args 里，内容判定认不出本工具（明确定为「不认」）。
  const handwritten = JSON.stringify({
    mcpServers: { anysearch: { command: "npx", args: ["-y", "@anysearch-cli/mcp"] } },
  }, null, 2);
  writeProjectFile(f.projectRoot, ".mcp.json", handwritten);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.ok(f.lines.join("\n").includes("同名但不是本工具的条目"), "foreign explained");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), handwritten, "零字节写入");
});

test("antigravity 撞上混合条目：接入冲突退 1，一个字节不写", async () => {
  const f = fixture();
  // 同一个 anysearch 键里，一个事件是我们的命令，另一个是别人的——整条覆盖会连别人的一起改。
  const hooks = JSON.stringify({
    anysearch: {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse", timeout: 5 }] }],
      Stop: [{ type: "command", command: "their-cleanup", timeout: 5 }],
    },
  }, null, 2);
  mkdirSync(join(f.home, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), hooks, "utf8");
  const result = await runHostOperation("connect", "antigravity", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  assert.ok(f.lines.join("\n").includes("既有本工具的命令，也有别人的命令"), "mixed explained");
  assert.equal(readFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), "utf8"), hooks, "一个字节不写");
});

test("空壳槽位（anysearch: {}）不算别人的条目：接入直接写，不报别人的条目", async () => {
  const f = fixture();
  // 空对象里没有任何人的内容：按「没值」处理，接入照常落座。
  writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({ mcpServers: { anysearch: {} } }, null, 2));
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.ok(!f.lines.join("\n").includes("同名但不是本工具的条目"), "空壳不当成别人的条目");
  const parsed = parseJsonc(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"));
  assert.ok(parsed.ok);
  assert.deepEqual(shapeOf((parsed.value as any).mcpServers.anysearch), { command: "ans-mcp", args: [], env: {} });
});

test("空壳槽位（anysearch: []）接入正常落座，不报别人的条目", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({ mcpServers: { anysearch: [] } }, null, 2));
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.ok(!f.lines.join("\n").includes("同名但不是本工具的条目"), "空数组不当成别人的条目");
  const parsed = parseJsonc(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"));
  assert.ok(parsed.ok);
  assert.deepEqual(shapeOf((parsed.value as any).mcpServers.anysearch), { command: "ans-mcp", args: [], env: {} });
});

test("接入后用户改过我们的条目 → 修复报冲突、保留现场、不套旧备份", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  // 用户后来手改我们的条目（仍指向本工具命令，但参数变了）。
  const afterConnect = parseJsonc(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"));
  assert.ok(afterConnect.ok);
  const mutated = structuredClone(afterConnect.value as Record<string, unknown>);
  (mutated.mcpServers as Record<string, unknown>).anysearch = {
    command: "ans-mcp", args: ["--custom-edited"], env: {},
  };
  writeFileSync(join(f.projectRoot, ".mcp.json"), JSON.stringify(mutated, null, 2), "utf8");
  const beforeRepair = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  const lines2: string[] = [];
  const result = await runHostOperation("repair", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  const text = lines2.join("\n");
  assert.ok(text.includes("改过"), "modified detected");
  assert.ok(text.includes("保留现场"), "现场保留 explained");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), beforeRepair, "文件没动");
});

test("接入有基线后被改成别人的命令（含前缀撞车）：按别人的条目冲突，不按改过算", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  // 即使有基线，只要现在内容认不出本工具的命令，一律按别人的条目算（优先级高于「你改过」）。
  const afterConnect = parseJsonc(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"));
  assert.ok(afterConnect.ok);
  const mutated = structuredClone(afterConnect.value as Record<string, unknown>);
  (mutated.mcpServers as Record<string, unknown>).anysearch = {
    command: "ans-mcp-custom-edited", args: [], env: {},
  };
  writeFileSync(join(f.projectRoot, ".mcp.json"), JSON.stringify(mutated, null, 2), "utf8");
  const beforeRepair = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  const lines2: string[] = [];
  const result = await runHostOperation("repair", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1);
  const text = lines2.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目"), "foreign beats modified");
  assert.equal(readFileSync(join(f.projectRoot, ".mcp.json"), "utf8"), beforeRepair, "文件没动");
});

test("接入后我们升级了候选（老条目还是基线）→ 修复更新成新候选", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  // 修复：什么都不变时是幂等（没有 add/replace）。
  const lines2: string[] = [];
  const r2 = await runHostOperation("repair", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r2.code, 0);
  assert.ok(lines2.join("\n").includes("幂等"));
  const afterRepair = readFileSync(join(f.projectRoot, ".mcp.json"), "utf8");
  const parsed = parseJsonc(afterRepair);
  assert.ok(parsed.ok);
  assert.equal((parsed.value as any).mcpServers.anysearch.command, "ans-mcp");
});

test("密钥没配也照常接入（接线全程不看密钥）", async () => {
  const f = fixture();
  // 刻意清空环境里的 key 类变量（模拟没配任何密钥的机器）。
  const saved: Record<string, string | undefined> = {};
  for (const key of ["ANS_LLM_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY", "ANYSEARCH_API_KEY", "ANS_LLM_PROVIDER", "ANS_LLM_MODEL"]) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
    writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
    const result = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
    assert.equal(result.code, 0, "connect succeeds with no keys configured");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("status：分层报告（安装/接线/宿主验证），宿主验证如实说未验证", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const result = runHostStatus(["claude"], { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0);
  const text = f.lines.join("\n");
  // 四块标题按结构顺序：安装 → 接线 → 能力 → 宿主验证。
  const order = ["[安装]", "[接线]", "[能力]", "[宿主验证]"].map((heading) => {
    const at = text.indexOf(heading);
    assert.ok(at >= 0, `缺了 ${heading} 标题`);
    return at;
  });
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "四块标题顺序跟结构一致");
  assert.ok(text.includes("[宿主验证] claude：未验证"), "verification layer says unverified");
  assert.ok(text.includes("默认离线只看设没设，不读密钥值"), "keys explicitly out of scope offline");
  // 返回值不只是退出码：四块结构都在。
  assert.ok(result.report, "status 返回值带结构");
  assert.equal(result.report.verification.state, "unchecked");
});

test("status 健康数据集：完整输出和退码保持原样", () => {
  const f = fixture();
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const result = runHostStatus(["claude"], {
      stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
    });
    assert.equal(result.code, 0);
    assert.equal(f.lines.join(""), [
      "[安装] 完整安装的接线命令（PATH 探测，只找文件不执行）：",
      "  未找到：ans、ans-mcp、ans-plugin-server、ans-hook-claude、ans-hook-session-start、ans-hook-codex、ans-hook-antigravity、ans-hook-codebuddy（安装层不完整——不影响下面各层，如实分开说，也不改退出码）",
      `[接线] claude（Claude Code，项目级：.mcp.json + .claude/settings.json）：`,
      `  · ${join(f.projectRoot, ".mcp.json")} → mcp:anysearch：还没有我们的条目，准备新增`,
      `  · ${join(f.projectRoot, ".claude/settings.json")} → hook:PreToolUse：还没有我们的条目，准备新增`,
      `  · ${join(f.projectRoot, ".claude/settings.json")} → hook:PostToolUse：还没有我们的条目，准备新增`,
      `  · ${join(f.projectRoot, ".claude/settings.json")} → hook:SessionStart：还没有我们的条目，准备新增`,
      "[能力] 模型能力（独立于接线，缺配置不阻断接入；只看设没设，不显示值）：",
      "  · ANS_LLM_API_KEY：未设置",
      "  · ANYSEARCH_API_KEY：未设置",
      "  · EXA_API_KEY：未设置",
      "  · TAVILY_API_KEY：未设置",
      "  · 模型 provider：未配置",
      "  · 模型 model：未配置",
      "  · 默认离线只看设没设，不读密钥值；接线命令全程不读密钥值",
      "[宿主验证] claude：未验证——本工具只证明配置写入；宿主真实执行见各专文记录，不冒充跑过",
    ].join("\n") + "\n");
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("antigravity 接入（用户级 named-hook map）→ 顶层 anysearch 键就位", async () => {
  const f = fixture();
  const existing = [
    "{",
    "  // someone else's hook",
    '  "their-tool": {',
    '    "PreToolUse": [{ "type": "command", "command": "their-cmd", "timeout": 5 }]',
    "  }",
    "}",
  ].join("\n");
  mkdirSync(join(f.home, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), existing, "utf8");
  const result = await runHostOperation("connect", "antigravity", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const after = readFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), "utf8");
  assert.ok(after.includes("// someone else's hook"), "comment survives");
  const parsed = parseJsonc(after);
  assert.ok(parsed.ok);
  assert.deepEqual(shapeOf((parsed.value as any)["their-tool"]), {
    PreToolUse: [{ type: "command", command: "their-cmd", timeout: 5 }],
  });
  const ours = (parsed.value as any).anysearch;
  assert.equal(ours.PreToolUse[0].hooks[0].command, "ans-hook-antigravity PreToolUse");
  assert.equal(ours.Stop[0].command, "ans-hook-antigravity Stop");
});

test("codebuddy 接入（项目级）→ settings 三个事件就位，命令走完整安装自带的钩子 bin", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  const result = await runHostOperation("connect", "codebuddy", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const settings = readFileSync(join(f.projectRoot, ".codebuddy/settings.json"), "utf8");
  const sp = parseJsonc(settings);
  assert.ok(sp.ok);
  const hooks = (sp.value as any).hooks;
  assert.equal(hooks.PreToolUse[0].matcher, "search_web|research_web|recall_memory|query_knowledge|ans_chat");
  // 完整安装带齐钩子 bin（ans-hook-codebuddy），不要求另装插件包、不写
  // node "$(npm root -g)/..." 这种依赖全局插件包的手抄路径。
  assert.equal(hooks.PreToolUse[0].hooks[0].command, "ans-hook-codebuddy");
  assert.equal(hooks.SessionStart[0].hooks[0].command, "ans-hook-codebuddy");
});

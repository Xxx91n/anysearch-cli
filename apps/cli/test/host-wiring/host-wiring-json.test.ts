// 机器契约（--json）：一份文档、动作/原因枚举、前后哈希、status 结构。
// 断言只看 JSON 字段、退出码、stdout/stderr 分流和磁盘事实；不断言人话措辞。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation, runHostStatus, type HostWriteSeam } from "../../src/host-wiring/run.js";
import { listHostIds } from "../../src/host-wiring/hosts.js";
import { HOST_REASONS, type HostJson, type HostStatusReport } from "../../src/host-wiring/report.js";
import { runHost } from "../../src/commands/host.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";

const HANDWRITTEN_ANYSEARCH = JSON.stringify({
  mcpServers: { anysearch: { command: "user-wrote-this-by-hand" } },
}, null, 2);

interface JsonRun {
  code: number;
  doc?: HostJson;
  stdout: string;
  stderr: string;
}

async function runJson(
  f: { projectRoot: string; home: string },
  op: "preview" | "connect" | "repair" | "remove",
  host = "claude",
  extra: { dryRun?: boolean; env?: NodeJS.ProcessEnv; write?: HostWriteSeam } = {},
): Promise<JsonRun> {
  const out: string[] = [];
  const err: string[] = [];
  // 这些用例只验信封；装完验证另有用例，跑 config 层避免依赖本地 build。
  const result = await runHostOperation(op, host, {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    projectRoot: f.projectRoot,
    home: f.home,
    json: true,
    verify: "config",
    ...extra,
  });
  const stdout = out.join("");
  return {
    code: result.code,
    doc: stdout.trim().length > 0 ? JSON.parse(stdout) as HostJson : undefined,
    stdout,
    stderr: err.join(""),
  };
}

function statusJson(
  f: { projectRoot: string; home: string },
  hosts: string[],
): { code: number; doc?: HostJson; report?: HostStatusReport; stderr: string } {
  const out: string[] = [];
  const err: string[] = [];
  const result = runHostStatus(hosts, {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    projectRoot: f.projectRoot,
    home: f.home,
    json: true,
  });
  const stdout = out.join("");
  return {
    code: result.code,
    doc: stdout.trim().length > 0 ? JSON.parse(stdout) as HostJson : undefined,
    report: result.report,
    stderr: err.join(""),
  };
}

function unitsOf(doc: HostJson, suffix: string) {
  const file = doc.files.find((entry) => entry.path.endsWith(suffix));
  assert.ok(file, `文档里没有 ${suffix}`);
  return file.units;
}

test("--json：stdout 恰好一份文档，人话全走 stderr；不带 --json 时反过来", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);

  const json = await runJson(f, "connect");
  assert.equal(json.code, 0, json.stderr);
  assert.ok(json.doc, "stdout 是一份文档");
  assert.equal(json.stdout.trim().split("\n")[0], "{", "stdout 没有别的文字");
  assert.ok(json.stderr.length > 0, "人话进了 stderr");

  const plainOut: string[] = [];
  const plainErr: string[] = [];
  const plain = await runHostOperation("connect", "claude", {
    stdout: (t) => plainOut.push(t), stderr: (t) => plainErr.push(t),
    projectRoot: f.projectRoot, home: f.home,
    verify: "config",
  });
  assert.equal(plain.code, 0);
  assert.ok(plainOut.join("").includes("接入 claude"), "不带 --json 时 stdout 有人话");
  assert.ok(!plainOut.join("").trim().startsWith("{"), "不带 --json 时 stdout 不是文档");
  assert.equal(plainErr.join(""), "", "不带 --json 时 stderr 不混人话");
});

test("信封字段齐；files/units 结构固定；原文三样不进文档", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { code, doc } = await runJson(f, "connect");
  assert.ok(doc);
  assert.equal(code, doc.exitCode);

  // command 由 CLI 命令层给（直接调库没 argv 时省略）；其余信封字段必须齐。
  for (const key of [
    "product", "version", "generatedAt", "action", "host", "projectRoot",
    "dryRun", "exitCode", "summary", "files", "nextSteps",
  ]) {
    assert.ok(key in doc, `信封缺 ${key}`);
  }
  assert.equal(doc.product, "ans");
  assert.equal(doc.action, "connect");
  assert.equal(doc.host, "claude");
  assert.equal(doc.projectRoot, f.projectRoot);
  assert.equal(doc.dryRun, false);
  assert.ok(doc.summary.add > 0, "summary 记了动作数");

  const mcp = doc.files.find((entry) => entry.path.endsWith(".mcp.json"));
  assert.ok(mcp);
  for (const key of ["path", "scope", "format", "exists", "units"]) assert.ok(key in mcp, `文件缺 ${key}`);
  assert.equal(mcp.scope, "project");
  assert.equal(mcp.format, "jsonc");
  assert.equal(mcp.exists, true);
  assert.equal(typeof mcp.beforeHash, "string", "写了已有文件就给 beforeHash");
  assert.equal(typeof mcp.afterHash, "string", "written 后给 afterHash");
  assert.equal(typeof mcp.backup, "string", "真跑且原文件存在就给 backup");
  for (const unit of mcp.units) {
    assert.equal(typeof unit.id, "string");
    assert.equal(typeof unit.action, "string");
    assert.equal(typeof unit.note, "string");
  }
  const serialized = JSON.stringify(doc);
  for (const forbidden of ["currentText", "currentCanonical", "baselineCanonical"]) {
    assert.ok(!serialized.includes(forbidden), `文档里出现了 ${forbidden}`);
  }
});

test("preview：不新增 action 枚举，报 connect + dryRun；dry-run 不给 backup，afterHash 按计划后文本算", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);

  const preview = await runJson(f, "preview");
  assert.equal(preview.code, 0, preview.stderr);
  assert.ok(preview.doc);
  assert.equal(preview.doc.action, "connect", "preview 不新增枚举值");
  assert.equal(preview.doc.dryRun, true);
  for (const file of preview.doc.files) {
    assert.ok(!("backup" in file), "dry-run 不给 backup");
    assert.equal(typeof file.afterHash, "string", "计划后的文本也算哈希");
  }

  const real = await runJson(f, "connect");
  assert.ok(real.doc);
  for (const file of preview.doc.files) {
    const written = real.doc.files.find((entry) => entry.path === file.path);
    assert.equal(file.afterHash, written?.afterHash, "dry-run 的 afterHash 跟真跑后的实际内容一致");
    assert.equal(file.beforeHash, written?.beforeHash, "beforeHash 是同一份原文");
  }
});

test("reason 七值可达：foreign / modified / mixed-group / duplicate / unreadable / syntax-error / parent-not-table", async () => {
  const reasons = new Set<string>();

  // foreign：同名但不是本工具。
  {
    const f = fixture();
    writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
    writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
    const { doc } = await runJson(f, "remove");
    assert.ok(doc);
    const unit = unitsOf(doc, ".mcp.json").find((u) => u.id === "mcp:anysearch");
    assert.equal(unit?.action, "n/a");
    assert.equal(unit?.reason, "foreign");
    reasons.add(unit!.reason!);
  }

  // modified：接完以后用户改了我们的条目。
  {
    const f = fixture();
    writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
    writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
    assert.equal((await runJson(f, "connect")).code, 0);
    writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({
      mcpServers: { anysearch: { command: "ans-mcp", args: ["--custom-edited"], env: {} } },
    }, null, 2));
    const { doc } = await runJson(f, "repair");
    assert.ok(doc);
    const unit = unitsOf(doc, ".mcp.json").find((u) => u.id === "mcp:anysearch");
    assert.equal(unit?.action, "conflict");
    assert.equal(unit?.reason, "modified");
    reasons.add(unit!.reason!);
  }

  // mixed-group：同一个槽位里既有我们的命令也有别人的。
  {
    const f = fixture();
    const hooks = JSON.stringify({
      anysearch: {
        PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse", timeout: 5 }] }],
        Stop: [{ type: "command", command: "their-cleanup", timeout: 5 }],
      },
    }, null, 2);
    mkdirSync(join(f.home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), hooks, "utf8");
    const { doc } = await runJson(f, "connect", "antigravity");
    assert.ok(doc);
    const unit = unitsOf(doc, "hooks.json").find((u) => u.id === "named:anysearch");
    assert.equal(unit?.action, "conflict");
    assert.equal(unit?.reason, "mixed-group");
    reasons.add(unit!.reason!);
  }

  // duplicate：同一个钩子数组里出现两条我们的条目。
  {
    const f = fixture();
    const ours = { matcher: ".*", hooks: [{ type: "command", command: "ans-hook-claude", timeout: 5 }] };
    writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
    writeProjectFile(f.projectRoot, ".claude/settings.json", JSON.stringify({
      hooks: { PreToolUse: [ours, ours] },
    }, null, 2));
    const { doc } = await runJson(f, "connect");
    assert.ok(doc);
    const unit = unitsOf(doc, "settings.json").find((u) => u.id === "hook:PreToolUse");
    assert.equal(unit?.action, "conflict");
    assert.equal(unit?.reason, "duplicate");
    reasons.add(unit!.reason!);
  }

  // unreadable：文件在但读不出来（拿目录当配置文件）。
  {
    const f = fixture();
    mkdirSync(join(f.projectRoot, ".mcp.json"));
    writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
    const { doc } = await runJson(f, "connect");
    assert.ok(doc);
    const file = doc.files.find((entry) => entry.path.endsWith(".mcp.json"));
    assert.equal(file?.reason, "unreadable");
    assert.equal(typeof file?.readFailed, "string");
    assert.equal(file?.units[0].reason, "unreadable");
    reasons.add(file!.reason!);
  }

  // syntax-error：文件语法坏了。
  {
    const f = fixture();
    writeProjectFile(f.projectRoot, ".mcp.json", '{ "mcpServers": ');
    writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
    const { doc } = await runJson(f, "connect");
    assert.ok(doc);
    const file = doc.files.find((entry) => entry.path.endsWith(".mcp.json"));
    assert.equal(file?.reason, "syntax-error");
    assert.equal(file?.units[0].reason, "syntax-error");
    assert.equal(typeof file?.unsafe, "string", "unsafe 存解析器原文");
    assert.notEqual(file?.unsafe, "JSON 语法解析失败", "不是一句固定中文");
    reasons.add(file!.reason!);
  }

  // parent-not-table：父键存在但不是表，没法安全落座。
  {
    const f = fixture();
    mkdirSync(join(f.home, ".codex"), { recursive: true });
    writeFileSync(join(f.home, ".codex/config.toml"), 'mcp_servers = "oops"\n', "utf8");
    const { doc } = await runJson(f, "connect", "codex", { env: {} });
    assert.ok(doc);
    const unit = unitsOf(doc, "config.toml").find((u) => u.id === "mcp:anysearch");
    assert.equal(unit?.action, "conflict");
    assert.equal(unit?.reason, "parent-not-table");
    reasons.add(unit!.reason!);
  }

  assert.deepEqual([...reasons].sort(), [...HOST_REASONS].sort(), "七个原因值都可达");
});

test("remove 的原因：基线一致不给，改过才给 modified", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  assert.equal((await runJson(f, "connect")).code, 0);

  const clean = await runJson(f, "remove", "claude", { dryRun: true });
  assert.ok(clean.doc);
  const cleanUnit = unitsOf(clean.doc, ".mcp.json").find((u) => u.id === "mcp:anysearch");
  assert.equal(cleanUnit?.action, "remove");
  assert.ok(!("reason" in (cleanUnit ?? {})), "基线一致时不需要解释原因");

  writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: ["--custom-edited"], env: {} } },
  }, null, 2));
  const modified = await runJson(f, "remove", "claude", { dryRun: true });
  assert.ok(modified.doc);
  const modifiedUnit = unitsOf(modified.doc, ".mcp.json").find((u) => u.id === "mcp:anysearch");
  assert.equal(modifiedUnit?.action, "remove");
  assert.equal(modifiedUnit?.reason, "modified");
});

test("remove 无基线但内容等于候选：按规则表同样不给 reason", async () => {
  const f = fixture();
  // 手写但逐字等于候选：没有写入记录，也没有「为什么不是候选」可说。
  writeProjectFile(f.projectRoot, ".mcp.json", JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: [], env: {} } },
  }, null, 2));
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const run = await runJson(f, "remove", "claude", { dryRun: true });
  assert.ok(run.doc);
  const unit = unitsOf(run.doc, ".mcp.json").find((u) => u.id === "mcp:anysearch");
  assert.equal(unit?.action, "remove");
  assert.ok(!("reason" in (unit ?? {})), "等于候选时 reason 为空");
});

test("Windows 含 % 的参数不写可复现 command（cmd 会展开）", async (t) => {
  if (process.platform !== "win32") {
    t.skip("只有 Windows 的 cmd 会展开 %");
    return;
  }
  const f = fixture();
  const percent = join(f.projectRoot, "100%cfg");
  mkdirSync(percent);
  const out: string[] = [];
  const code = await runHost(["connect", "claude", "--json", "--dry-run", "--project", percent], {
    stdout: (x) => out.push(x), stderr: () => {}, projectRoot: f.projectRoot,
  });
  assert.equal(code, 0);
  const doc = JSON.parse(out.join("")) as HostJson;
  assert.ok(!("command" in doc), "不给一条可能落到别的目录的命令");
});

test("--json 下 --help 走 stderr，stdout 不混帮助", async () => {
  const f = fixture();
  const out: string[] = [];
  const err: string[] = [];
  const code = await runHost(["connect", "claude", "--json", "--help"], {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), projectRoot: f.projectRoot,
  });
  assert.equal(code, 0);
  assert.equal(out.join(""), "", "帮助不冒充结果文档");
  assert.ok(err.join("").includes("Usage: ans host"), "帮助改走 stderr");
});

test("dry-run 撞冲突：nextSteps 跟真跑同一结论，不劝 repair", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { code, doc } = await runJson(f, "preview");
  assert.equal(code, 1);
  assert.ok(doc);
  assert.deepEqual(doc.nextSteps, [], "冲突没有能直接跑的命令；说明留在 stderr");
});

test("真跑撞冲突：没写的文件不给 afterHash / backup", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { code, doc } = await runJson(f, "connect");
  assert.equal(code, 1);
  assert.ok(doc);
  for (const file of doc.files) {
    assert.ok(!("afterHash" in file), "一个字节没写就不能有 afterHash");
    assert.ok(!("backup" in file), "没进写阶段就没有备份");
    assert.equal(file.written, false, "真跑要给「这次写没写」的标记");
  }
});

test("写盘失败：备份发生了也不在文档里报 backup", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const out: string[] = [];
  const result = await runHostOperation("connect", "claude", {
    stdout: (t) => out.push(t),
    projectRoot: f.projectRoot,
    home: f.home,
    json: true,
    verify: "config",
    write: { rename: { rename: () => { throw new Error("injected rename failure"); } } },
  });
  assert.equal(result.code, 1);
  const doc = JSON.parse(out.join("")) as HostJson;
  for (const file of doc.files) {
    assert.ok(!("afterHash" in file), "没写成功就没有 afterHash");
    assert.ok(!("backup" in file), "backup 只证明写成功，不证明备份发生过");
    assert.equal(file.written, false, "中途失败也要能看出这个文件没写");
  }
});

test("写前重读：计划后出现的文件，文档里 exists 报 true、written 报 false", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { code, doc } = await runJson(f, "connect", "claude", {
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith(".mcp.json")) writeFileSync(absPath, "{}", "utf8");
      },
    },
  });
  assert.equal(code, 1);
  assert.ok(doc);
  const mcp = doc.files.find((file) => file.path.endsWith(".mcp.json"));
  assert.ok(mcp);
  assert.equal(mcp.exists, true, "盘上已经有了就要报 true");
  assert.equal(mcp.written, false, "我们没写它");
});

test("写前重读：计划时在、写前没了的文件，文档里 exists 报 false", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { code, doc, stderr } = await runJson(f, "connect", "claude", {
    write: {
      beforeWrite: (absPath) => {
        if (absPath.endsWith(".mcp.json")) rmSync(absPath, { force: true });
      },
    },
  });
  assert.equal(code, 1);
  assert.match(stderr, /写前重读失败——文件已经不在/);
  assert.ok(doc);
  const mcp = doc.files.find((file) => file.path.endsWith(".mcp.json"));
  assert.ok(mcp);
  assert.equal(mcp.exists, false, "盘上已经没了就要报 false");
  assert.equal(mcp.written, false, "我们没写它");
});

test("真跑新建文件：写成功后 exists 翻成 true 并给 afterHash", async () => {
  const f = fixture();
  const { code, doc } = await runJson(f, "connect");
  assert.equal(code, 0);
  assert.ok(doc);
  for (const file of doc.files) {
    assert.equal(file.exists, true, "写成功后 exists 要按盘上事实翻");
    assert.equal(typeof file.afterHash, "string");
    assert.equal(file.written, true, "写成功要给 written: true");
    assert.ok(!("backup" in file), "新建文件没有原文可备份");
  }
});

test("status：先有结构再渲染；单宿主 hosts 长度 1 且顶层 host 同时给出", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", HANDWRITTEN_ANYSEARCH);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { code, doc, report, stderr } = statusJson(f, ["claude"]);
  assert.equal(code, 1, "有冲突退 1");
  assert.ok(report, "返回值带结构");
  for (const key of ["install", "wiring", "capability", "verification", "hosts"] as const) {
    assert.ok(key in report, `结构缺 ${key}`);
  }
  assert.equal(report.hosts.length, 1);
  assert.equal(report.hosts[0].host, "claude");
  assert.equal(report.verification.state, "unchecked");
  assert.equal(report.wiring.hosts[0].conflict, true);

  assert.ok(doc, stderr);
  assert.equal(doc.action, "status");
  assert.equal(doc.host, "claude", "单宿主时顶层 host 也给出");
  assert.equal(doc.hosts?.length, 1);
  assert.equal(doc.hosts?.[0].host, "claude");
  assert.ok(Array.isArray(doc.hosts?.[0].files));
  assert.equal(doc.hosts?.[0].verification?.state, "unchecked", "离线也给安全字段，脚本能按宿主分支");
  assert.equal(doc.verification?.state, "unchecked", "顶层聚合结论离线也给");
  assert.ok(!("checks" in (doc.verification ?? {})), "checks 原文照旧不进 JSON");
  for (const file of doc.files) {
    assert.ok(!("afterHash" in file), "status 是只读快照，不给 afterHash");
    assert.ok(!("backup" in file), "status 没写过盘，不给 backup");
    assert.ok(!("written" in file), "status 不是执行记录，不给 written");
    assert.equal(file.host, "claude", "按宿主分组时每条文件标出宿主");
  }
  assert.equal(doc.files.length, doc.hosts![0].files.length, "顶层 files 是所有宿主的合集");
  const unit = unitsOf(doc, ".mcp.json").find((u) => u.id === "mcp:anysearch");
  assert.equal(unit?.reason, "foreign");
});

test("status 查全部：hosts 按宿主分组，顶层 host 为 null", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const { doc } = statusJson(f, listHostIds());
  assert.ok(doc);
  assert.equal(doc.host, null);
  assert.equal(doc.hosts?.length, listHostIds().length);
  assert.deepEqual(doc.hosts?.map((entry) => entry.host), listHostIds());
  // claude 写 .mcp.json、codebuddy 写 mcp.json：两条都在，拍平后靠 host 字段区分，不是无名重复。
  const claudeMcp = doc.files.find((file) => file.host === "claude" && file.path.endsWith(".mcp.json"));
  const codebuddyMcp = doc.files.find((file) => file.host === "codebuddy" && file.path.endsWith("mcp.json"));
  assert.ok(claudeMcp, "文档里没有 claude 的 MCP 文件");
  assert.ok(codebuddyMcp, "文档里没有 codebuddy 的 MCP 文件");
  assert.notEqual(claudeMcp.path, codebuddyMcp.path, "两个宿主不再共用同一个 MCP 文件");
});

test("--json 下用法错退 2、不产出文档；list 不提供 --json", async () => {
  const f = fixture();
  const out: string[] = [];
  const err: string[] = [];
  const opts = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), projectRoot: f.projectRoot };

  assert.equal(await runHost(["connect", "no-such-host", "--json"], opts), 2);
  assert.equal(out.join(""), "", "未知宿主：stdout 不产出文档");
  assert.ok(err.join("").includes("no-such-host"));

  assert.equal(await runHost(["list", "--json"], opts), 2);
  assert.equal(out.join(""), "", "list 不提供 --json");

  assert.equal(await runHost(["--json"], opts), 2, "无子命令不提供 --json");
  assert.equal(out.join(""), "");

  assert.equal(await runHost(["status", "--json", "--dry-run"], opts), 2, "status 配 --dry-run 是用法错");
  assert.equal(await runHost(["preview", "claude", "--json", "--dry-run"], opts), 2, "preview 配 --dry-run 是用法错");
});

test("--json + --dry-run 合法：CLI 层说清 dryRun 且不写文件", async () => {
  const f = fixture();
  const out: string[] = [];
  const err: string[] = [];
  const code = await runHost(["connect", "claude", "--json", "--dry-run"], {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), projectRoot: f.projectRoot,
  });
  assert.equal(code, 0, err.join(""));
  const doc = JSON.parse(out.join("")) as HostJson;
  assert.equal(doc.action, "connect");
  assert.equal(doc.dryRun, true);
  assert.ok(doc.summary.add > 0);
  assert.equal(doc.command.replace(/["']/g, ""), "ans host connect claude --json --dry-run", "command 记录实际 argv");

  // 带空格的参数要按 shell 规则加引号，否则拿文档里的命令复现会多出位置参数。
  const spaced = join(f.projectRoot, "with space");
  mkdirSync(spaced);
  const out2: string[] = [];
  const code2 = await runHost(["connect", "claude", "--json", "--dry-run", "--project", spaced], {
    stdout: (t) => out2.push(t), stderr: () => {}, projectRoot: f.projectRoot,
  });
  assert.equal(code2, 0);
  const doc2 = JSON.parse(out2.join("")) as HostJson;
  assert.ok(
    doc2.command.includes(`"${spaced}"`) || doc2.command.includes(`'${spaced}'`),
    `带空格的参数要加引号：${doc2.command}`,
  );
});

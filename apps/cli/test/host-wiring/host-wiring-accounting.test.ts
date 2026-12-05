// 记账真实性（#815）：op 记有效方向、units 只记真写对的、基线按 unit 合并、
// 收尾重算、失败路径不留孤儿 tmp / 备份。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation, runHostStatus } from "./run-without-probes.js";
import { closeInterruptedRecord } from "../../src/host-wiring/run.js";
import { computePlan } from "../../src/host-wiring/plan.js";
import { HOSTS } from "../../src/host-wiring/hosts.js";
import { removeJsoncPath, parseJsonc } from "../../src/host-wiring/jsonc-edit.js";
import { appendEntry, baselineEntryFor, wiringRoot, type JournalEntry } from "../../src/host-wiring/journal.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";

function journalLines(root: string): JournalEntry[] {
  return readFileSync(join(root, "journal.jsonl"), "utf8")
    .trimEnd().split("\n").filter(Boolean).map((line) => JSON.parse(line) as JournalEntry);
}

/** 测试读 mcp.json：只取 mcpServers.anysearch，顺便验证形状存在。 */
function anysearchEntry(value: unknown): unknown {
  if (value === null || typeof value !== "object" || !("mcpServers" in value)) return undefined;
  const servers = value.mcpServers;
  if (servers === null || typeof servers !== "object" || !("anysearch" in servers)) return undefined;
  return servers.anysearch;
}

test("repair 续收中断的 remove：新记的 op 仍是 remove，下一次 repair 不会接回去", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });

  // 模拟 remove 写了一半：mcp 的条目删了，settings 还没动。
  const removed = removeJsoncPath(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), ["mcpServers", "anysearch"]);
  assert.ok(removed.ok);
  writeProjectFile(f.projectRoot, "mcp.json", removed.text);
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-remove-half", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });

  // 第一次 repair 续收 remove，但 settings 写盘失败——新记的 partial 必须还是 remove。
  const lines1: string[] = [];
  const r1 = await runHostOperation("repair", "claude", {
    stdout: (t) => lines1.push(t), projectRoot: f.projectRoot, home: f.home,
    write: { rename: { rename: () => { throw new Error("injected rename failure"); } } },
  });
  assert.equal(r1.code, 1, lines1.join("\n"));
  const failedEntry = journalLines(root).at(-1)!;
  assert.equal(failedEntry.op, "remove", "op 记有效方向，不记命令名 repair");

  // 第一次失败没把 dir 弄坏，下一次 repair 仍按 remove 走，不会把刚删的条目接回去。
  const lines2: string[] = [];
  const r2 = await runHostOperation("repair", "claude", {
    stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(r2.code, 0, lines2.join("\n"));
  const done = journalLines(root).at(-1)!;
  assert.equal(done.status, "done");
  assert.equal(done.op, "remove");
  const mcp = parseJsonc(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"));
  assert.ok(mcp.ok);
  const mcpValue = mcp.value as { mcpServers?: Record<string, unknown> };
  assert.equal(mcpValue.mcpServers?.anysearch, undefined, "removal not re-connected");
  const settings = parseJsonc(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"));
  assert.ok(settings.ok);
  const settingsValue = settings.value as { hooks?: Record<string, unknown> };
  assert.equal(settingsValue.hooks?.PostToolUse, undefined, "resumed remove finished");
});

test("写后验证没过：不把候选写进基线；repair 认得出是自己写的那份并重写", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  // 写盘成功，但 mcp 的文件内容被换成另一种「认得出本工具」的条目——自检会失败。
  const wrong = JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: ["--not-the-candidate"], env: {} } },
  }, null, 2);
  const lines1: string[] = [];
  const r1 = await runHostOperation("connect", "claude", {
    stdout: (t) => lines1.push(t), projectRoot: f.projectRoot, home: f.home,
    write: {
      writeFile: (path, text) => {
        writeFileSync(path, path.includes("mcp.json") ? wrong : text, "utf8");
      },
    },
  });
  assert.equal(r1.code, 1, lines1.join("\n"));
  const root = wiringRoot("project", f.projectRoot, f.home);
  const failedEntry = journalLines(root).at(-1)!;
  assert.equal(failedEntry.status, "partial");
  assert.equal(failedEntry.units?.["mcp:anysearch"], undefined, "验证失败的候选不能入基线");
  assert.ok(failedEntry.units?.["hook:PreToolUse"], "验证通过的单元照常入基线");

  // status 不能把这份「我们自己写的、写后没验证」的内容说成用户手写的。
  const status = runHostStatus(["claude"], {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {},
  });
  assert.equal(status.code, 1);
  const statusText = f.lines.join("\n");
  assert.ok(statusText.includes("上次是我们写的条目，写后没通过验证"), "归因是自家未验证写入：" + statusText);
  assert.ok(!statusText.includes("可能是你手写的同名条目"), "不诬告用户手写");

  // repair：账本证明这个文件上次是我们写的、写后没验证，内容也认得出是本工具 → 按候选重写。
  const lines2: string[] = [];
  const r2 = await runHostOperation("repair", "claude", {
    stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(r2.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("上次是我们写的条目，写后没通过验证"), "repair 说清依据");
  assert.ok(!text.includes("没有写入记录"), "不再走「没有写入记录」那条死路");
  const rewritten = parseJsonc(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"));
  assert.ok(rewritten.ok);
  assert.deepEqual(
    anysearchEntry(rewritten.value),
    { command: "ans-mcp", args: [], env: {} },
  );
});

test("自家未验证写入：connect 仍然保留现场，只有 repair 会重写", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const wrong = JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: ["--not-the-candidate"], env: {} } },
  }, null, 2);
  const r1 = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
    write: {
      writeFile: (path, text) => {
        writeFileSync(path, path.includes("mcp.json") ? wrong : text, "utf8");
      },
    },
  });
  assert.equal(r1.code, 1);

  const lines2: string[] = [];
  const r2 = await runHostOperation("connect", "claude", {
    stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(r2.code, 1, "connect 不替用户决定覆盖");
  const text = lines2.join("\n");
  assert.ok(text.includes("上次是我们写的条目，写后没通过验证"), "说清证据");
  assert.ok(text.includes("ans host repair <宿主> 重写"), "点名下一步能跑的命令，参数位置给宿主");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), wrong, "现场保留");
});

test("baselineEntryFor 按 unit 跨 entry 合并：中断行只带一部分也不丢旧基线", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const target = join(f.projectRoot, "mcp.json");
  const file = { path: target, scope: "project" as const, written: true, verified: true };
  appendEntry(root, {
    id: "entry-full", ts: "2026-12-04T00:00:00.000Z", op: "connect", host: "claude",
    status: "done", files: [file], units: { "mcp:anysearch": "A", "hook:SessionStart": "B" },
  });
  appendEntry(root, {
    id: "entry-partial", ts: "2026-12-04T00:00:01.000Z", op: "connect", host: "claude",
    status: "partial", files: [file], units: { "mcp:anysearch": "A2" },
  });
  const merged = baselineEntryFor(root, "claude", target, ["mcp:anysearch", "hook:SessionStart"]);
  assert.ok(merged);
  assert.deepEqual(merged.units, { "mcp:anysearch": "A2", "hook:SessionStart": "B" });
  assert.equal(merged.entry.id, "entry-partial", "记录本身仍取最近一条");

  // remove 行按设计 units 为空；写后没验证也不能当成「全都没写对」抹掉旧基线。
  appendEntry(root, {
    id: "entry-remove-unverified", ts: "2026-12-04T00:00:02.000Z", op: "remove", host: "claude",
    status: "partial", files: [{ ...file, verified: false }], units: {},
  });
  const afterRemove = baselineEntryFor(root, "claude", target, ["mcp:anysearch", "hook:SessionStart"]);
  assert.deepEqual(afterRemove?.units, { "mcp:anysearch": "A2", "hook:SessionStart": "B" });
});

test("写盘后验证失败的行是反向证据：不从更早账本借回旧基线、不判「你改过」", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const root = wiringRoot("project", f.projectRoot, f.home);
  const target = join(f.projectRoot, "mcp.json");
  // 更早的成功基线。
  appendEntry(root, {
    id: "entry-old-baseline", ts: "2026-12-04T00:00:00.000Z", op: "connect", host: "claude",
    status: "done",
    files: [{ path: target, scope: "project", written: true, verified: true }],
    units: { "mcp:anysearch": "OLD-CANDIDATE" },
  });
  // 这一次写盘后验证失败：写过的文件 verified=false，units 里没有没写对的单元。
  const wrong = JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: ["--our-wrong-write"], env: {} } },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", wrong);
  appendEntry(root, {
    id: "entry-failed-verify", ts: "2026-12-04T00:00:01.000Z", op: "connect", host: "claude",
    status: "partial",
    files: [{ path: target, scope: "project", written: true, verified: false }],
    units: {},
  });

  const lines: string[] = [];
  const r = await runHostOperation("connect", "claude", { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 1, lines.join("\n"));
  const text = lines.join("\n");
  assert.ok(text.includes("上次是我们写的条目，写后没通过验证"), "按「自家未验证写入」归因，不借旧基线");
  assert.ok(!text.includes("你改过"), "旧基线不能把我们的写错判成用户改动");
});

test("同一文件里验证通过的单元仍入基线，只丢验证失败的那个", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const lines: string[] = [];
  const r = await runHostOperation("connect", "claude", {
    stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home,
    write: {
      writeFile: (path, text) => {
        // 只弄坏 PreToolUse / PostToolUse 的命令，SessionStart 保持正确。
        writeFileSync(path, path.includes("settings.json")
          ? text.replaceAll("ans-hook-claude", "ans-hook-claude-broken")
          : text, "utf8");
      },
    },
  });
  assert.equal(r.code, 1, lines.join("\n"));
  const root = wiringRoot("project", f.projectRoot, f.home);
  const last = journalLines(root).at(-1)!;
  assert.equal(last.status, "partial");
  assert.ok(last.units?.["hook:SessionStart"], "验证通过的单元入基线");
  assert.equal(last.units?.["hook:PreToolUse"], undefined, "验证失败的单元不入基线");
  assert.equal(last.units?.["hook:PostToolUse"], undefined, "验证失败的单元不入基线");
  assert.ok(last.units?.["mcp:anysearch"], "另一个文件的通过单元照常入账");
});

test("幂等收尾重算全量 units：不把中断行的部分基线固化成 done", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  const root = wiringRoot("project", f.projectRoot, f.home);
  const journalFile = join(root, "journal.jsonl");
  const doneUnits = JSON.parse(readFileSync(journalFile, "utf8").trimEnd().split("\n").pop()!).units as Record<string, string>;
  // 模拟：文件全写完了，但进程死在收尾前；部分基线还是错的。
  writeFileSync(journalFile, "", "utf8");
  appendEntry(root, {
    id: "op-closeout-gap", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: true, verified: true },
    ],
    units: { "bogus:unit": "stale" },
  });
  const lines: string[] = [];
  const r = await runHostOperation("repair", "claude", { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, lines.join("\n"));
  const last = journalLines(root).at(-1)!;
  assert.equal(last.status, "done");
  assert.equal(last.op, "connect");
  assert.equal(last.units?.["bogus:unit"], undefined, "中断行的假基线不带进 done");
  assert.deepEqual(Object.keys(last.units ?? {}).sort(), Object.keys(doneUnits).sort(), "按当前文件事实重算全量");
});

test("status 对「文件都写完并验证过、只差收尾」不谎报没验证", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-closeout-only", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: true, verified: true },
    ],
    units: {},
  });
  const lines: string[] = [];
  const status = runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(status.code, 1, "中断仍然退 1，要人续收");
  const text = lines.join("\n");
  assert.ok(text.includes("只差收尾记录"), "说清是收尾缺失");
  assert.ok(!text.includes("有文件写了但没验证"), "不诬告没验证");
});

test("中断文案不把「本来就不用动」的文件报成没写", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  // 只让 mcp.json 需要新增；settings.json 保持不动。
  const removed = removeJsoncPath(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), ["mcpServers", "anysearch"]);
  assert.ok(removed.ok);
  writeProjectFile(f.projectRoot, "mcp.json", removed.text);
  const failedLines: string[] = [];
  const failed = await runHostOperation("connect", "claude", {
    stdout: (t) => failedLines.push(t), projectRoot: f.projectRoot, home: f.home,
    write: { rename: { rename: () => { throw new Error("injected rename failure"); } } },
  });
  assert.equal(failed.code, 1, failedLines.join("\n"));
  const lines: string[] = [];
  runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  const text = lines.join("\n");
  assert.match(text, /mcp\.json 没写/, "真该动的文件要说没写");
  assert.ok(!/settings\.json 没写/.test(text), "不用动的文件不能报没写");
});

test("中断文案同时说清「没写」和「写了没验证」两类文件", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-both-reasons", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  const lines: string[] = [];
  const status = runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  const text = lines.join("\n");
  assert.match(text, /settings\.json 没写/);
  assert.match(text, /mcp\.json 写了但没验证/, "写了没验证的那一类也要点名文件");
  const view = status.report?.wiring.hosts.find((host) => host.host === "claude")?.interrupted;
  assert.deepEqual(view?.files, [join(f.projectRoot, ".claude/settings.json")], "JSON 的 files 只放没写的");
  assert.deepEqual(view?.unverified, [join(f.projectRoot, "mcp.json")], "JSON 也有写了没验证的清单");
});

test("status 把「账本说写过、文件已经不在了」单列，不混进没写", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  unlinkSync(join(f.projectRoot, "mcp.json"));
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-connect-missing", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false }],
    units: {},
  });

  const lines: string[] = [];
  const status = runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  const text = lines.join("\n");
  assert.match(text, /mcp\.json 文件不在了/);
  assert.doesNotMatch(text, /mcp\.json 没写/, "写过又被删，不能说没写");
  const view = status.report?.wiring.hosts.find((host) => host.host === "claude")?.interrupted;
  assert.deepEqual(view?.missing, [join(f.projectRoot, "mcp.json")]);
  assert.equal(view?.unverified, undefined, "不在了就不再算没验证");
});

test("remove 方向文件已经不在算到位，不报文件不在了", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-remove-missing", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false }],
    units: {},
  });

  const lines: string[] = [];
  const status = runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  const text = lines.join("\n");
  assert.doesNotMatch(text, /文件不在了/, "remove 的目标就是文件不在");
  assert.match(text, /只差收尾记录/);
  const view = status.report?.wiring.hosts.find((host) => host.host === "claude")?.interrupted;
  assert.equal(view?.missing, undefined);
  assert.equal(view?.unverified, undefined);
});

test("remove 方向还在的文件说「没删干净」，不说「写了但没验证」", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-remove-leftover", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false }],
    units: {},
  });

  const lines: string[] = [];
  runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  const text = lines.join("\n");
  assert.match(text, /mcp\.json 的条目没删干净/);
  assert.doesNotMatch(text, /写了但没验证/);
});

test("remove 方向没动过的文件说「的条目没删」", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-remove-unwritten", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: false, verified: false }],
    units: {},
  });

  const lines: string[] = [];
  runHostStatus(["claude"], { stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.match(lines.join("\n"), /mcp\.json 的条目没删/);
});

test("收尾时文件在但读不回来：报读失败，不混成文件不见了", () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const plan = computePlan(HOSTS.claude, "connect", { projectRoot: f.projectRoot, home: f.home, env: {} });
  const entry: JournalEntry = {
    id: "op-closeout-unreadable", ts: new Date().toISOString(), op: "connect", host: "claude", status: "partial",
    files: plan.files.map((file) => ({
      path: file.absPath, scope: file.file.scope, written: true, verified: true,
    })),
    units: {},
  };
  // 用目录顶替文件：existsSync 为真，读出来是 EISDIR。
  unlinkSync(join(f.projectRoot, "mcp.json"));
  mkdirSync(join(f.projectRoot, "mcp.json"));
  const lines: string[] = [];
  const ok = closeInterruptedRecord(plan, entry, f.projectRoot, f.home, (t) => lines.push(t));
  assert.equal(ok, false, lines.join(""));
  assert.match(lines.join("\n"), /文件在，但读不回来/);
  assert.doesNotMatch(lines.join("\n"), /文件不见了/);
});

test("收尾失败时按文件保留验证结论：验过的仍是 true，缺文件的才是 false", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  const plan = computePlan(HOSTS.claude, "connect", { projectRoot: f.projectRoot, home: f.home, env: {} });
  const entry: JournalEntry = {
    id: "op-closeout-fail", ts: new Date().toISOString(), op: "connect", host: "claude", status: "partial",
    files: plan.files.map((file) => ({
      path: file.absPath, scope: file.file.scope, written: true, verified: true,
    })),
    units: {},
  };
  // 计划算出后、收尾验证前，settings 不见了：这是收尾失败的真实时序。
  unlinkSync(join(f.projectRoot, ".claude/settings.json"));
  const lines: string[] = [];
  const ok = closeInterruptedRecord(plan, entry, f.projectRoot, f.home, (t) => lines.push(t));
  assert.equal(ok, false, lines.join(""));
  assert.ok(lines.join("").includes("文件不见了"));
  const root = wiringRoot("project", f.projectRoot, f.home);
  const last = journalLines(root).at(-1)!;
  const bySuffix = (suffix: string) => last.files.find((file) => file.path.endsWith(suffix));
  assert.equal(bySuffix("mcp.json")?.verified, true, "先验过的文件保持 true");
  assert.equal(bySuffix("settings.json")?.verified, false, "缺文件的才是 false");
  assert.equal(bySuffix("settings.json")?.written, true, "written 是历史事实，不因为文件后来被删就改");
});

test("rename 失败不收尾：tmp 删掉，已建的备份进 journal", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const lines: string[] = [];
  const r = await runHostOperation("connect", "claude", {
    stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home,
    write: { rename: { rename: () => { throw new Error("injected rename failure"); } } },
  });
  assert.equal(r.code, 1, lines.join("\n"));
  const leftovers = readdirSync(f.projectRoot, { recursive: true }) as string[];
  for (const name of leftovers) {
    assert.ok(!name.includes(".tmp-anshost-"), `no unclaimed tmp: ${name}`);
  }
  const root = wiringRoot("project", f.projectRoot, f.home);
  const last = journalLines(root).at(-1)!;
  assert.equal(last.status, "partial");
  const backed = last.files.filter((file) => file.backup);
  assert.ok(backed.length > 0, "备份必须进 journal");
  for (const file of backed) assert.ok(existsSync(file.backup!), `backup exists: ${file.backup}`);
  const onDisk = readdirSync(join(root, "backups"), { recursive: true }) as string[];
  const referenced = new Set(journalLines(root).flatMap((entry) => entry.files.map((file) => file.backup).filter(Boolean)));
  for (const name of onDisk) {
    const abs = join(root, "backups", name);
    if (!existsSync(abs) || !name.endsWith(".bak")) continue;
    assert.ok(referenced.has(abs), `backup claimed by journal: ${abs}`);
  }
});

// 宿主接线「移除 / 中断续收」测试。
// 断言核心：
//   移除只摘本工具条目（资料/对话/账目/凭据一个不动）、幂等、用户改过照样按
//   接线证明删但说清楚；同名但不是本工具的条目（foreign）不删、退 0、单独点名；
//   混合条目不动、退 1；中断状态可诊断（status 报中断），repair 按当前文件现状
//   续收完成，不盲目套旧备份。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation, runHostStatus } from "./run-without-probes.js";
import { parseJsonc } from "../../src/host-wiring/jsonc-edit.js";
import { parseTomlSafe } from "../../src/host-wiring/toml-edit.js";
import { wiringRoot, appendEntry } from "../../src/host-wiring/journal.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";
import { shapeOf } from "../helpers/toml-shape.js";

async function connectedClaude(f: ReturnType<typeof fixture>): Promise<void> {
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const r = await runHostOperation("connect", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0);
}

test("移除：只摘自家条目，别人家的东西、资料、对话、账目、凭据全不动", async () => {
  const f = await (async () => fixture())();
  await connectedClaude(f);
  // 用户数据：项目配置、研究资料库、项目索引（对话/账目在里面）、用户凭据。
  writeProjectFile(f.projectRoot, ".ans/config.toml", '[llm]\nprovider = "anthropic"\n');
  const dbBytes = "fake-fake-sqlite-bytes-research-data";
  writeProjectFile(f.projectRoot, ".ans/project-index.db", dbBytes);
  mkdirSync(join(f.home, ".ans"), { recursive: true });
  writeFileSync(join(f.home, ".ans/server-token"), "fake-token-not-a-secret-leak", "utf8");
  const journalBefore = readFileSync(join(f.projectRoot, ".ans/host-wiring/journal.jsonl"), "utf8");

  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("移除只摘了本工具在宿主配置里的条目"), "removal scope stated");
  assert.ok(text.includes("资料、对话、账目和凭据都没动"), "data untouched stated");
  // mcp.json：anysearch 没了，context7 和注释还在。
  const mcp = readFileSync(join(f.projectRoot, "mcp.json"), "utf8");
  assert.ok(mcp.includes("// Upstash context7"), "comment survives");
  const mp = parseJsonc(mcp);
  assert.ok(mp.ok);
  assert.equal((mp.value as any).mcpServers.anysearch, undefined);
  assert.deepEqual(shapeOf((mp.value as any).mcpServers.context7), {
    command: "npx", args: ["-y", "@upstash/context7-mcp"],
  });
  // settings.json：我们的三个事件没了；别人的 hook 和 permissions 还在。
  const settings = readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8");
  const sp = parseJsonc(settings);
  assert.ok(sp.ok);
  assert.equal((sp.value as any).permissions.allow[0], "Bash(git:*)");
  assert.equal((sp.value as any).hooks.PreToolUse.length, 1);
  assert.equal((sp.value as any).hooks.PreToolUse[0].matcher, "read_file");
  assert.equal((sp.value as any).hooks.PostToolUse, undefined);
  assert.equal((sp.value as any).hooks.SessionStart, undefined);
  // 资料/对话/账目/凭据：字节不动。
  assert.equal(readFileSync(join(f.projectRoot, ".ans/config.toml"), "utf8"), '[llm]\nprovider = "anthropic"\n');
  assert.equal(readFileSync(join(f.projectRoot, ".ans/project-index.db"), "utf8"), dbBytes);
  assert.equal(readFileSync(join(f.home, ".ans/server-token"), "utf8"), "fake-token-not-a-secret-leak");
  // journal 只增不减（恢复依据保留）。
  const journalAfter = readFileSync(join(f.projectRoot, ".ans/host-wiring/journal.jsonl"), "utf8");
  assert.ok(journalAfter.length > journalBefore.length);
  assert.ok(journalAfter.startsWith(journalBefore), "old entries preserved");
});

test("移除幂等：再移除一次无事可做", async () => {
  const f = fixture();
  await connectedClaude(f);
  await runHostOperation("remove", "claude", { stdout: f.out, projectRoot: f.projectRoot, home: f.home });
  const before = readFileSync(join(f.projectRoot, "mcp.json"), "utf8");
  const lines2: string[] = [];
  const r2 = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r2.code, 0);
  assert.ok(lines2.join("\n").includes("幂等"));
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), before);
});

test("移除时条目被用户改过 → 照样按接线证明删，输出里说清楚", async () => {
  const f = fixture();
  await connectedClaude(f);
  // 用户改了我们的条目（比如调了 timeout）。
  const parsed = parseJsonc(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"));
  assert.ok(parsed.ok);
  const mutated = structuredClone(parsed.value as Record<string, unknown>);
  (mutated.mcpServers as Record<string, unknown>).anysearch = {
    command: "ans-mcp", args: ["--user-added"], env: {},
  };
  writeFileSync(join(f.projectRoot, "mcp.json"), JSON.stringify(mutated, null, 2), "utf8");
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0);
  const text = lines2.join("\n");
  assert.ok(text.includes("你改过"), "modified state reported");
  const after = parseJsonc(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"));
  assert.ok(after.ok);
  assert.equal((after.value as any).mcpServers.anysearch, undefined, "removed by wiring proof");
});

test("移除手写的本工具条目（认得出命令、没有写入记录）：照样删，说清没有写入记录", async () => {
  const f = fixture();
  // 用户手写了 command: ans-mcp 的条目（从未经过 connect，journal 无记录）——
  // 接线证明成立，按规则表删；写入证明没有，note 要说清，不能当成「你改过」。
  const handwritten = JSON.stringify({
    mcpServers: {
      context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
      anysearch: { command: "ans-mcp", args: ["--mine"], env: {} },
    },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", handwritten);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("没有写入记录"), "no-record removal explained");
  assert.ok(!text.includes("你改过"), "not misattributed as user-modified");
  const after = parseJsonc(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"));
  assert.ok(after.ok);
  assert.equal((after.value as any).mcpServers.anysearch, undefined, "removed by wiring proof");
  assert.deepEqual(shapeOf((after.value as any).mcpServers.context7), { command: "npx", args: ["-y", "@upstash/context7-mcp"] });
});

test("codex 移除（用户级 TOML）：我们的表和段没了，别的表原样", async () => {
  const f = fixture();
  const config = [
    "# user config",
    'model = "gpt-5"',
    "",
    "[mcp_servers.context7]",
    'command = "npx"',
    "",
    "[mcp_servers.anysearch]",
    'command = "ans-mcp"',
    "startup_timeout_sec = 60",
    "",
    "[[hooks.SessionStart]]",
    'matcher = "startup"',
    'hooks = [{ type = "command", command = "my-other-tool --hook", timeout = 5 }]',
    "",
    "[[hooks.PreToolUse]]",
    'matcher = ".*(search_web)$"',
    'hooks = [{ type = "command", command = "ans-hook-codex", timeout = 5 }]',
  ].join("\n") + "\n";
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), config, "utf8");
  const result = await runHostOperation("remove", "codex", { stdout: f.out, projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(result.code, 0, f.lines.join("\n"));
  const after = readFileSync(join(f.home, ".codex/config.toml"), "utf8");
  assert.ok(after.includes("# user config"));
  assert.ok(after.includes("[mcp_servers.context7]"));
  assert.ok(after.includes('command = "my-other-tool --hook"'));
  assert.ok(!after.includes("mcp_servers.anysearch"));
  assert.ok(!after.includes("ans-hook-codex"));
  const parsed = parseTomlSafe(after);
  assert.ok(parsed.ok);
});

test("中断可诊断：journal 落了 planned 没写文件 → status 报中断，repair 续收完成", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  // 手工模拟「journal 已落 planned、文件还没写」的中断状态。
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-fake-interrupt", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "planned",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: false, verified: false },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  // status：报中断。
  const linesStatus: string[] = [];
  runHostStatus(["claude"], { stdout: (t) => linesStatus.push(t), projectRoot: f.projectRoot, home: f.home });
  const statusText = linesStatus.join("\n");
  assert.ok(statusText.includes("中断"), "interruption diagnosed");
  assert.ok(statusText.includes("没写"), "unwritten files listed");
  assert.ok(statusText.includes("repair"), "repair hint given");
  // repair：续上（文件还没写过 → 全部 add）→ 完成。
  const linesRepair: string[] = [];
  const r = await runHostOperation("repair", "claude", { stdout: (t) => linesRepair.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, linesRepair.join("\n"));
  assert.ok(linesRepair.join("\n").includes("没做完"), "interruption acknowledged");
  const mp = parseJsonc(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"));
  assert.ok(mp.ok);
  assert.deepEqual(shapeOf((mp.value as any).mcpServers.anysearch), { command: "ans-mcp", args: [], env: {} });
  assert.ok(readFileSync(join(f.projectRoot, "mcp.json"), "utf8").includes("// Upstash context7"), "other tool's comment survives the resumed repair");
  // journal 收尾为 done。
  const journal = readFileSync(join(root, "journal.jsonl"), "utf8");
  const last = JSON.parse(journal.trimEnd().split("\n").pop()!);
  assert.equal(last.status, "done");
});

test("中断在半个文件（partial）：repair 只补没写的，已写的不重写", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  // 模拟：第一个文件已按接入后状态写好、第二个没写；journal 记 partial。
  // 用编辑器写出「接入后」的第一文件（跟真实流程一致的形态）。
  const { writeJsoncPath } = await import("../../src/host-wiring/jsonc-edit.js");
  const seeded = writeJsoncPath(MCP_JSON_WITH_COMMENT, ["mcpServers", "anysearch"], { command: "ans-mcp", args: [], env: {} });
  assert.ok(seeded.ok);
  writeProjectFile(f.projectRoot, "mcp.json", seeded.text);
  const root = wiringRoot("project", f.projectRoot, f.home);
  appendEntry(root, {
    id: "op-fake-partial", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: true,
        afterHash: "x" },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: { "mcp:anysearch": JSON.stringify({ command: "ans-mcp", args: [], env: {} }) },
  });
  const lines2: string[] = [];
  const r = await runHostOperation("repair", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, lines2.join("\n"));
  // 已写的文件字节不变（repair 没重写它——unchanged）。
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), seeded.text);
  // 没写的文件补齐。
  const sp = parseJsonc(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"));
  assert.ok(sp.ok);
  const hooks = (sp.value as any).hooks;
  assert.equal(hooks.PreToolUse.length, 2);
  assert.deepEqual(shapeOf(hooks.SessionStart), [
    { matcher: "startup", hooks: [{ type: "command", command: "ans-hook-session-start --envelope", timeout: 5 }] },
  ]);
  // 续收完的 done 行记全单元基线（含本次没动的 mcp:anysearch）。
  const journalAfter = readFileSync(join(root, "journal.jsonl"), "utf8");
  const doneEntry = journalAfter.trimEnd().split("\n").map((l) => JSON.parse(l)).at(-1) as any;
  assert.equal(doneEntry.status, "done");
  assert.ok(doneEntry.units["mcp:anysearch"], "unchanged unit recorded in baseline");
  assert.ok(doneEntry.units["hook:PreToolUse"], "acting unit recorded in baseline");
  // 用户续收后再改已写文件的条目 → repair 归因是「你改过」，不是「没有写入记录」。
  const mutated = parseJsonc(seeded.text);
  assert.ok(mutated.ok);
  const cloned = structuredClone(mutated.value as Record<string, unknown>);
  (cloned.mcpServers as Record<string, unknown>).anysearch = { command: "ans-mcp", args: ["--user-edit"], env: {} };
  writeFileSync(join(f.projectRoot, "mcp.json"), JSON.stringify(cloned, null, 2), "utf8");
  const lines3: string[] = [];
  const r3 = await runHostOperation("repair", "claude", { stdout: (t) => lines3.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r3.code, 1, "conflict stops the repair");
  const text3 = lines3.join("\n");
  assert.ok(text3.includes("改过"), "attributed as user-modified");
  assert.ok(!text3.includes("没有写入记录"), "not misattributed as no-record");
});

test("中断的移除 + 空壳槽位：repair 能收尾，不会永远退 1", async () => {
  const f = fixture();
  const shell = JSON.stringify({ mcpServers: { anysearch: {} } }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", shell);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  // 上次 remove 中断、记录没收尾；mcp.json 里剩一个空壳槽位（没有任何人的内容）。
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: true, verified: false },
    ],
    units: {},
  });
  const lines2: string[] = [];
  const r = await runHostOperation("repair", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, lines2.join("\n"));
  assert.ok(lines2.join("\n").includes("已验证到位"), "收尾成功");
  const journal = readFileSync(join(wiringRoot("project", f.projectRoot, f.home), "journal.jsonl"), "utf8");
  const last = JSON.parse(journal.trimEnd().split("\n").pop()!);
  assert.equal(last.status, "done");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), shell, "空壳不动");
});

test("中断的移除 + 别人的同名槽位：repair 收尾时点名保留，不误删", async () => {
  const f = fixture();
  const foreign = JSON.stringify({ mcpServers: { anysearch: { command: "some-other-anysearch-server" } } }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", foreign);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-fake-remove-foreign", ts: new Date().toISOString(), op: "remove", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: true, verified: false },
    ],
    units: {},
  });
  const lines2: string[] = [];
  const r = await runHostOperation("repair", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("已验证到位"), "收尾成功");
  assert.ok(text.includes("同名但不是本工具的条目，保留不动"), "foreign 点名");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), foreign, "foreign 不动");
});

test("journal.ts 的 wiringRoot 与 journal 文件路径一致（项目级/用户级）", () => {
  const f = fixture();
  assert.equal(wiringRoot("project", f.projectRoot, f.home), join(f.projectRoot, ".ans/host-wiring"));
  assert.equal(wiringRoot("user", f.projectRoot, f.home), join(f.home, ".ans/host-wiring"));
});

test("移除撞上同名但不是本工具的条目：不删、退 0、单独点名（包名在 args 里也不认）", async () => {
  const f = fixture();
  // 用户手写的同名条目：命令是 npx，包名在 args 里——内容判定认不出本工具，判 foreign。
  // 这种写法明确定为「不认」（按 args 认会误删别人提到 anysearch 的条目）。
  const foreign = JSON.stringify({
    mcpServers: {
      context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
      anysearch: { command: "npx", args: ["-y", "@anysearch-cli/mcp"] },
    },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", foreign);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目，保留不动；要清掉请手动编辑"), "foreign entry called out");
  assert.ok(!text.includes("没有需要改动的条目（幂等）"), "不拿幂等话术糊过去");
  // 别人的条目一个字节没动；context7 也还在。
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), foreign);
});

test("移除自家未验证写入：文案说「上次是我们写的」，不暗示手写", async () => {
  const f = fixture();
  const wrong = JSON.stringify({
    mcpServers: { anysearch: { command: "ans-mcp", args: ["--wrong-after-write"], env: {} } },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", wrong);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-failed-write", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [{ path: join(f.projectRoot, "mcp.json"), scope: "project", written: true, verified: false }],
    units: {},
  });
  const lines: string[] = [];
  const result = await runHostOperation("remove", "claude", {
    stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 0, lines.join("\n"));
  const text = lines.join("\n");
  assert.ok(text.includes("上次是我们写的条目，写后没通过验证"), "按自家未验证写入归因");
  assert.ok(!text.includes("可能是你手写的同名条目"), "不再暗示用户手写");
});

test("codex 移除撞上别人的同名表：不删、退 0、单独点名", async () => {
  const f = fixture();
  const config = [
    "# user config",
    "[mcp_servers.anysearch]",
    'command = "some-other-anysearch-server"',
    "",
  ].join("\n");
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), config, "utf8");
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "codex", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目，保留不动；要清掉请手动编辑"), "foreign table called out");
  assert.equal(readFileSync(join(f.home, ".codex/config.toml"), "utf8"), config, "一个字节没动");
});

test("移除撞上空壳槽位（anysearch: null）：不当成别人的条目，退 0 不说别人的条目", async () => {
  const f = fixture();
  const shell = JSON.stringify({ mcpServers: { anysearch: null } }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", shell);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(!text.includes("同名但不是本工具的条目"), "空壳不当成别人的条目");
  assert.ok(text.includes("幂等"), "generic idempotent note");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), shell, "空壳不动");
});

test("codex 移除撞上空表壳 [mcp_servers.anysearch]：走幂等，中断的 remove 也能收尾", async () => {
  const f = fixture();
  const shell = [
    "# user config",
    "[mcp_servers.anysearch]",
    "",
  ].join("\n");
  mkdirSync(join(f.home, ".codex"), { recursive: true });
  writeFileSync(join(f.home, ".codex/config.toml"), shell, "utf8");
  // 直接 remove：空表壳不算别人的条目，走幂等且原文不动。
  const lines1: string[] = [];
  const r1 = await runHostOperation("remove", "codex", { stdout: (t) => lines1.push(t), projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(r1.code, 0, lines1.join("\n"));
  assert.ok(!lines1.join("\n").includes("同名但不是本工具的条目"), "空表不当成别人的条目");
  assert.ok(lines1.join("\n").includes("幂等"), "走幂等口径");
  assert.equal(readFileSync(join(f.home, ".codex/config.toml"), "utf8"), shell, "空表不动");
  // 中断的 remove 收尾：presenceCanonical 同样把空 TOML 表按没值算，repair 能顺利收尾。
  appendEntry(wiringRoot("user", f.projectRoot, f.home), {
    id: "op-fake-codex-remove", ts: new Date().toISOString(), op: "remove", host: "codex",
    status: "partial",
    files: [{ path: join(f.home, ".codex/config.toml"), scope: "user", written: true, verified: false }],
    units: {},
  });
  const lines2: string[] = [];
  const r2 = await runHostOperation("repair", "codex", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home, env: {} });
  assert.equal(r2.code, 0, lines2.join("\n"));
  assert.ok(lines2.join("\n").includes("已验证到位"), "TOML 空表收尾成功");
  assert.equal(readFileSync(join(f.home, ".codex/config.toml"), "utf8"), shell, "空表仍不动");
});

test("remove --dry-run 撞上别人的同名条目：退 0、单独点名、不说幂等、零字节改动", async () => {
  const f = fixture();
  const foreign = JSON.stringify({
    mcpServers: { anysearch: { command: "bash run-ans-mcp.sh" } },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", foreign);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", {
    stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目，保留不动；要清掉请手动编辑"), "点名保留");
  assert.ok(text.includes("上面点名的是别人的，保留"), "结论单独说明保留别人的条目");
  assert.ok(text.includes("本次一个字节都没写"), "dry-run 保持不写文件的承诺口径");
  assert.ok(!text.includes("无需移除（幂等）"), "结论不拿幂等糊过去");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), foreign, "零字节改动");
});

test("remove 撞上 foreign 又撞上另一个文件语法坏：早退报告也点名保留", async () => {
  const f = fixture();
  const foreign = JSON.stringify({
    mcpServers: { anysearch: { command: "bash run-ans-mcp.sh" } },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", foreign);
  writeProjectFile(f.projectRoot, ".claude/settings.json", "{ 这不是 JSON");
  const lines: string[] = [];
  const result = await runHostOperation("remove", "claude", {
    stdout: (t) => lines.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(result.code, 1, "语法坏仍然是阻塞，退 1");
  const text = lines.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目，保留不动"), "早退也点名 foreign，不只列冲突");
  assert.ok(text.includes("语法解析失败"), "另一个文件的冲突照常列");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), foreign, "一个字节都没动");
});

test("remove 撞上别人的同名条目且存在未收尾中断：真跑和 dry-run 都退 1 且点名保留", async () => {
  const f = fixture();
  const foreign = JSON.stringify({
    mcpServers: { anysearch: { command: "npm i -g @anysearch-cli/cli" } },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", foreign);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  appendEntry(wiringRoot("project", f.projectRoot, f.home), {
    id: "op-pending-connect", ts: new Date().toISOString(), op: "connect", host: "claude",
    status: "partial",
    files: [
      { path: join(f.projectRoot, "mcp.json"), scope: "project", written: false, verified: false },
      { path: join(f.projectRoot, ".claude/settings.json"), scope: "project", written: false, verified: false },
    ],
    units: {},
  });
  // dry-run：退 1、计划行点名、结论同时说保留别人条目和中断没续上。
  const dryLines: string[] = [];
  const dryRes = await runHostOperation("remove", "claude", {
    stdout: (t) => dryLines.push(t), projectRoot: f.projectRoot, home: f.home, dryRun: true,
  });
  assert.equal(dryRes.code, 1, dryLines.join("\n"));
  const dryText = dryLines.join("\n");
  assert.ok(dryText.includes("同名但不是本工具的条目，保留不动；要清掉请手动编辑"), "dry-run 点名保留");
  assert.ok(dryText.includes("上面点名的是别人的，保留"), "dry-run 结论同步说明保留");
  assert.ok(dryText.includes("本次一个字节都没写"), "dry-run 保持不写文件口径");
  assert.ok(dryText.includes("中断也没续上"), "dry-run 指出中断");
  // 真跑：退 1、同样点名保留别人条目并提示中断没续上，文件不动。
  const realLines: string[] = [];
  const realRes = await runHostOperation("remove", "claude", {
    stdout: (t) => realLines.push(t), projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(realRes.code, 1, realLines.join("\n"));
  const realText = realLines.join("\n");
  assert.ok(realText.includes("同名但不是本工具的条目，保留不动；要清掉请手动编辑"), "真跑点名保留");
  assert.ok(realText.includes("上面点名的是别人的，保留"), "真跑结论说明保留");
  assert.ok(realText.includes("中断没续上"), "真跑指出中断");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), foreign, "零字节改动");
});

test("移除写路径（删我们的钩子 + 留着别人同名的 MCP 条目）：只删我们的，别人的保留并点名", async () => {
  const f = fixture();
  const foreignMcp = JSON.stringify({
    mcpServers: { anysearch: { command: "/opt/ans-mcp/xxx" } },
  }, null, 2);
  const settingsWithOurs = JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-claude", timeout: 5 }] }],
    },
  }, null, 2);
  writeProjectFile(f.projectRoot, "mcp.json", foreignMcp);
  writeProjectFile(f.projectRoot, ".claude/settings.json", settingsWithOurs);
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "claude", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 0, lines2.join("\n"));
  const text = lines2.join("\n");
  assert.ok(text.includes("同名但不是本工具的条目，保留不动；要清掉请手动编辑"), "写路径也要点名保留的条目");
  assert.equal(readFileSync(join(f.projectRoot, "mcp.json"), "utf8"), foreignMcp, "别人同名 MCP 不动");
  const afterSettings = parseJsonc(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"));
  assert.ok(afterSettings.ok);
  assert.equal((afterSettings.value as any).hooks.PreToolUse, undefined, "我们的钩子已删");
});

test("移除撞上混合条目（一部分是我们的、一部分是别人的或无 command 钩子）：不删、退 1", async () => {
  const f = fixture();
  // antigravity 命名钩子：一个事件是我们的命令，另一个是别人的——整条删会连别人的一起删。
  const hooks = JSON.stringify({
    anysearch: {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse", timeout: 5 }] }],
      Stop: [{ type: "command", command: "their-cleanup", timeout: 5 }],
    },
  }, null, 2);
  mkdirSync(join(f.home, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), hooks, "utf8");
  const lines2: string[] = [];
  const result = await runHostOperation("remove", "antigravity", { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(result.code, 1, lines2.join("\n"));
  assert.match(lines2.join("\n"), /^\s+! .*named:anysearch/m, "冲突点名");
  assert.equal(readFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), "utf8"), hooks, "不删");

  // 另一个事件没写 command（例如 url 钩子）同样判混合，不删、退 1。
  const urlMixed = JSON.stringify({
    anysearch: {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "ans-hook-antigravity PreToolUse", timeout: 5 }] }],
      Stop: [{ type: "http", url: "https://example.com/hook" }],
    },
  }, null, 2);
  writeFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), urlMixed, "utf8");
  const lines3: string[] = [];
  const r2 = await runHostOperation("remove", "antigravity", { stdout: (t) => lines3.push(t), projectRoot: f.projectRoot, home: f.home });
  assert.equal(r2.code, 1, lines3.join("\n"));
  assert.equal(readFileSync(join(f.home, ".gemini/antigravity-cli/hooks.json"), "utf8"), urlMixed, "无 command 外部钩子不误删");
});

test("status 能力层：模型能力独立标未配置（只看设没设，不显示值）", () => {
  const f = fixture();
  const lines2: string[] = [];
  // 刻意注入空环境：一切未配置。
  runHostStatus(["claude"], { stdout: (t) => lines2.push(t), projectRoot: f.projectRoot, home: f.home, env: {} });
  const text = lines2.join("\n");
  assert.ok(text.includes("[能力]"), "capability layer present");
  assert.ok(text.includes("ANS_LLM_API_KEY：未设置"), "env key marked 未设置");
  assert.ok(text.includes("模型 provider：未配置"), "provider marked 未配置");
  assert.ok(text.includes("不显示值"), "no-value claim stated");
  // 设上 provider/model 之后（用户级 TOML），能力层如实翻成已配置。
  mkdirSync(join(f.home, ".ans"), { recursive: true });
  writeFileSync(join(f.home, ".ans/config.toml"), '[llm]\nprovider = "anthropic"\nmodel = "claude-sonnet-4-6"\n', "utf8");
  const lines3: string[] = [];
  runHostStatus(["claude"], { stdout: (t) => lines3.push(t), projectRoot: f.projectRoot, home: f.home, env: {} });
  const text3 = lines3.join("\n");
  assert.ok(text3.includes("模型 provider：已配置（user 层）"), "provider marked configured with layer");
  assert.ok(text3.includes("模型 model：已配置（user 层）"), "model marked configured with layer");
});

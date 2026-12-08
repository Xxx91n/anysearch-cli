// 验证本仓提交的本地文档保护钩子配置（.claude/settings.json 与 .agents/hooks.json）
// 与 `ans host connect` / `ans doctor` / `ans host remove` 完全共存：
// 不触发 mixed-group 冲突、doctor 报 ready、remove 时不误删 repo-doc-guard。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runHostOperation } from "./run-without-probes.js";
import { parseJsonc } from "../../src/host-wiring/jsonc-edit.js";
import { produceHost } from "../../src/commands/doctor/host.js";
import { fixture, writeProjectFile } from "./materials.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const REPO_CLAUDE_SETTINGS = readFileSync(join(REPO_ROOT, ".claude", "settings.json"), "utf8");
const REPO_AGY_HOOKS = readFileSync(join(REPO_ROOT, ".agents", "hooks.json"), "utf8");

test("claude: 仓库 .claude/settings.json 的 doc-guard 与 ans host connect/doctor/remove 共存不冲突", async () => {
  const f = fixture();
  writeProjectFile(f.projectRoot, ".claude/settings.json", REPO_CLAUDE_SETTINGS);

  // 1. connect 成功，不报 mixed-group 冲突。
  const connectRes = await runHostOperation("connect", "claude", {
    stdout: f.out,
    projectRoot: f.projectRoot,
    home: f.home,
  });
  assert.equal(connectRes.code, 0, f.lines.join("\n"));

  const afterConnect = parseJsonc(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"));
  assert.ok(afterConnect.ok);
  const preHooks = (afterConnect.value as any).hooks.PreToolUse;
  assert.equal(preHooks.length, 2, "doc-guard 组和 ans-hook-claude 组应各自独立并存");
  assert.equal(preHooks[0].hooks[0].command, "node scripts/hooks/doc-guard.mjs --host claude");
  assert.equal(preHooks[1].hooks[0].command, "ans-hook-claude");

  // 2. doctor 宿主层报告 claude 配置 ready。
  const entries = produceHost({
    cwd: f.projectRoot,
    configHome: f.home,
    env: {},
    db: { path: join(f.home, "anysearch.db") },
  });
  const claudeConfig = entries.find((e) => e.name === "宿主 claude 配置");
  assert.equal(claudeConfig?.state, "ready", claudeConfig?.detail);

  // 3. remove 只拆 ans-hook-claude，完整保留 doc-guard 组。
  const removeRes = await runHostOperation("remove", "claude", {
    stdout: () => {},
    projectRoot: f.projectRoot,
    home: f.home,
  });
  assert.equal(removeRes.code, 0);

  const afterRemove = parseJsonc(readFileSync(join(f.projectRoot, ".claude/settings.json"), "utf8"));
  assert.ok(afterRemove.ok);
  const remaining = (afterRemove.value as any).hooks.PreToolUse;
  assert.equal(remaining.length, 1, "remove 后必须保留 doc-guard 组");
  assert.equal(remaining[0].hooks[0].command, "node scripts/hooks/doc-guard.mjs --host claude");
});

test("antigravity: repo-doc-guard 与 ans host connect/doctor/remove 共存且不误删", async () => {
  const f = fixture();
  // 项目级 .agents/hooks.json 与用户级 hooks.json 里同时存在 repo-doc-guard。
  writeProjectFile(f.projectRoot, ".agents/hooks.json", REPO_AGY_HOOKS);
  const userHooksPath = join(f.home, ".gemini", "antigravity-cli", "hooks.json");
  mkdirSync(dirname(userHooksPath), { recursive: true });
  writeFileSync(userHooksPath, REPO_AGY_HOOKS, "utf8");

  // 1. connect 成功，用户级 hooks.json 里 repo-doc-guard 与 anysearch 并存。
  const connectRes = await runHostOperation("connect", "antigravity", {
    stdout: f.out,
    projectRoot: f.projectRoot,
    home: f.home,
  });
  assert.equal(connectRes.code, 0, f.lines.join("\n"));

  const afterConnect = parseJsonc(readFileSync(userHooksPath, "utf8"));
  assert.ok(afterConnect.ok);
  assert.ok("repo-doc-guard" in (afterConnect.value as any), "repo-doc-guard 必须保留");
  assert.ok("anysearch" in (afterConnect.value as any), "anysearch 应就位");

  // 2. doctor 宿主层报告 antigravity 配置 ready。
  const entries = produceHost({
    cwd: f.projectRoot,
    configHome: f.home,
    env: {},
    db: { path: join(f.home, "anysearch.db") },
  });
  const agyConfig = entries.find((e) => e.name === "宿主 antigravity 配置");
  assert.equal(agyConfig?.state, "ready", agyConfig?.detail);

  // 3. remove 只删 anysearch，保留 repo-doc-guard 与项目根 .agents/hooks.json。
  const removeRes = await runHostOperation("remove", "antigravity", {
    stdout: () => {},
    projectRoot: f.projectRoot,
    home: f.home,
  });
  assert.equal(removeRes.code, 0);

  const afterRemove = parseJsonc(readFileSync(userHooksPath, "utf8"));
  assert.ok(afterRemove.ok);
  assert.ok("repo-doc-guard" in (afterRemove.value as any), "remove 后 repo-doc-guard 必须保留");
  assert.ok(!("anysearch" in (afterRemove.value as any)), "remove 后 anysearch 应已移除");
  assert.equal(
    readFileSync(join(f.projectRoot, ".agents", "hooks.json"), "utf8"),
    REPO_AGY_HOOKS,
    "项目根 .agents/hooks.json 字节不应被改动",
  );
});

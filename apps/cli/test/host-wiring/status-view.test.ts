// status 的“算”：buildStatusView 只产数据，退出码与 report 四块在这里定。
// 不跑完整 connect；需要落文件的场景自己造项目目录。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregateVerification, buildStatusView } from "../../src/host-wiring/status.js";
import type { HostStatusVerificationBlock } from "../../src/host-wiring/report.js";
import { MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK, writeProjectFile } from "./materials.js";

const ROOT = mkdtempSync(join(tmpdir(), "ans-status-view-"));
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function roots(): { projectRoot: string; home: string } {
  const dir = join(ROOT, String(++seq));
  const projectRoot = join(dir, "project");
  const home = join(dir, "home");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { projectRoot, home };
}

const HANDWRITTEN = JSON.stringify({
  mcpServers: { anysearch: { command: "user-wrote-this-by-hand" } },
}, null, 2);

test("buildStatusView 离线：健康时 code 0，report 四块齐全", () => {
  const { projectRoot, home } = roots();
  writeProjectFile(projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const view = buildStatusView(["claude"], { projectRoot, home, env: {} }, "offline", new Map());
  assert.ok(view);
  assert.equal(view.code, 0);
  assert.equal(view.hosts.length, 1);
  assert.equal(view.report.hosts.length, 1);
  assert.equal(view.report.wiring.hosts[0]?.host, "claude");
  assert.equal(view.report.hosts[0]?.files.length, 2, "两家目标文件都在 report 里");
  assert.ok(view.report.install.commands.length > 0);
  assert.ok(view.report.install.missing.length > 0, "空 PATH 如实报缺 bin");
  assert.equal(view.report.verification.state, "unchecked");
});

test("buildStatusView 冲突：code 1，wiring 里点名冲突", () => {
  const { projectRoot, home } = roots();
  writeProjectFile(projectRoot, ".mcp.json", HANDWRITTEN);
  writeProjectFile(projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const view = buildStatusView(["claude"], { projectRoot, home, env: {} }, "offline", new Map());
  assert.ok(view);
  assert.equal(view.code, 1);
  assert.equal(view.report.wiring.hosts[0]?.conflict, true);
});

test("buildStatusView 用法错：返回 null，错误走 stderr", () => {
  const errs: string[] = [];
  const view = buildStatusView(["no-such-host"], {
    projectRoot: ROOT, home: ROOT, env: {}, stderr: (text) => errs.push(text),
  }, "offline", new Map());
  assert.equal(view, null);
  assert.match(errs.join(""), /no-such-host/);
  assert.match(errs.join(""), /没有这个宿主/);
});

function check(state: "ok" | "failed"): HostStatusVerificationBlock {
  return {
    state,
    detail: state,
    checkedAt: "2026-12-09T00:00:00.000Z",
    checks: [{ layer: "session", state, detail: state, ms: 1 }],
  };
}

test("aggregateVerification 全未验证：说清几个宿主没验", () => {
  const block = aggregateVerification([
    { state: "unchecked", detail: "没有 checks" },
    { state: "unchecked", detail: "没有 checks" },
  ], false);
  assert.equal(block.state, "unchecked");
  assert.equal(block.detail, "2 个宿主未验证");
  assert.equal(block.checkedAt, undefined);
});

test("aggregateVerification 有失败：失败优先，并点名未验证数量", () => {
  const block = aggregateVerification([
    check("failed"),
    { state: "unchecked", detail: "没有 checks" },
  ], false);
  assert.equal(block.state, "failed");
  assert.match(block.detail, /有宿主实测没全过/);
  assert.match(block.detail, /1 个宿主未验证/);
});

test("aggregateVerification 全通过：取最晚时间，限制去重合并", () => {
  const early = { ...check("ok"), checkedAt: "2026-12-08T00:00:00.000Z", limitation: "旧限制" };
  const late = { ...check("ok"), checkedAt: "2026-12-09T00:00:00.000Z", limitation: "新限制" };
  const block = aggregateVerification([early, late], true);
  assert.equal(block.state, "ok");
  assert.equal(block.detail, "本次实测全部通过");
  assert.equal(block.checkedAt, "2026-12-09T00:00:00.000Z");
  assert.equal(block.limitation, "旧限制；新限制");
  assert.equal(block.checks, undefined, "聚合块不带 checks");
});

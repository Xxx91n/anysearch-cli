// render 的纯文本入口：手搓 plan / view / checks，断言每一句，不跑完整流程。

import { test } from "node:test";
import assert from "node:assert/strict";
import { renderBlocked, renderPlan, renderStatusHuman, renderVerifyChecks } from "../../src/host-wiring/render.js";
import type { StatusView } from "../../src/host-wiring/status.js";
import type { HostJsonFile, HostStatusReport, HostStatusVerificationBlock } from "../../src/host-wiring/report.js";
import type { FilePlan, HostPlan, UnitActionKind } from "../../src/host-wiring/plan.js";
import type { HostDef, HostFileDef, UnitDef } from "../../src/host-wiring/hosts.js";

const UNIT: UnitDef = {
  type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"],
  candidate: { command: "ans-mcp", args: [], env: {} },
};

function plan(action: UnitActionKind, exists = false, currentText: string | null = null): HostPlan {
  const fileDef: HostFileDef = { scope: "project", relPath: ".mcp.json", format: "jsonc", units: [UNIT] };
  const host: HostDef = { id: "claude", title: "Claude Code", tier: "wired", todoAfterConnect: [], files: [fileDef] };
  const file: FilePlan = {
    file: fileDef, absPath: "/p/.mcp.json", exists, currentText,
    units: [{ unit: UNIT, action, note: "接线条目" }],
  };
  return { host, projectRoot: "/p", home: "/h", files: [file] };
}

test("renderPlan：文件缺席说明方向，动作记号逐单元", () => {
  const lines = renderPlan(plan("add"), "connect");
  assert.equal(lines[0], "文件 /p/.mcp.json（不存在，将新建）");
  assert.equal(lines[1], "  + mcp:anysearch：接线条目");
  const remove = renderPlan(plan("remove", true, "{}"), "remove");
  assert.equal(remove[0], "文件 /p/.mcp.json");
  assert.equal(remove[1], "  - mcp:anysearch：接线条目");
});

test("renderBlocked：冲突行、别人条目、被放弃的改动各就位", () => {
  const blocked = plan("conflict", true, "{}");
  blocked.files[0]!.units.push({
    unit: { ...UNIT, id: "hook:PreToolUse", path: ["hooks", "PreToolUse"] },
    action: "add",
    note: "要写的",
  });
  const lines = renderBlocked(blocked, "connect", ["  · /p/.mcp.json → mcp:anysearch：别人的"]);
  assert.match(lines[0]!, /这次接入没有动任何文件/);
  assert.ok(lines.some((line) => line.includes("! /p/.mcp.json → mcp:anysearch")));
  assert.ok(lines.some((line) => line.includes("别人的")));
  assert.ok(lines.some((line) => line.includes("这次一起放弃的改动")));
});

test("renderVerifyChecks：detail 只印前三行，长行截断，限制单独一行", () => {
  const detail = ["one", "x".repeat(400), "two", "three", "four"].join("\n");
  const lines = renderVerifyChecks([{
    layer: "session", state: "failed", ms: 12, detail, provenance: "per-platform-verification",
  }], "探针目录有 .git");
  const text = lines.join("\n");
  assert.match(text, /! 会话层（12ms）/);
  assert.match(text, /one/);
  assert.ok(!text.includes("four"), "第四行不印");
  assert.match(text, /…/, "超长 detail 截断");
  assert.match(text, /来源：per-platform-verification/);
  assert.match(text, /注意：探针目录有 \.git/);
});

test("renderStatusHuman：在位 ✓、缺 ·、老版本 ~、冲突 ! 各一套记号", () => {
  const files: HostJsonFile[] = [{
    path: "/p/.mcp.json", scope: "project", format: "jsonc", exists: true,
    units: [
      { id: "mcp:anysearch", action: "unchanged", note: "在位" },
      { id: "hook:PreToolUse", action: "add", note: "没写" },
      { id: "hook:PostToolUse", action: "replace", note: "老版本" },
      { id: "mcp:other", action: "conflict", note: "冲突" },
    ],
  }];
  const text = renderStatusHuman(view(files));
  assert.match(text, /✓ \/p\/\.mcp\.json → mcp:anysearch：在位（内容就是想要的）/);
  assert.match(text, /· \/p\/\.mcp\.json → hook:PreToolUse：没写/);
  assert.match(text, /~ \/p\/\.mcp\.json → hook:PostToolUse：老版本/);
  assert.match(text, /! \/p\/\.mcp\.json → mcp:other：冲突/);
  assert.match(text, /\[宿主验证\] claude：未验证/);
  assert.match(text, /下一步：ans host repair claude/);
});

function view(files: HostJsonFile[]): StatusView {
  const install = { commands: [{ bin: "ans", found: true }], missing: [] as string[] };
  const capability = {
    env: [{ key: "ANS_LLM_API_KEY", set: false }],
    provider: { configured: false },
    model: { configured: false },
  };
  const verification: HostStatusVerificationBlock = { state: "unchecked", detail: "没有 checks" };
  const report: HostStatusReport = {
    install,
    wiring: { hosts: [{ host: "claude", conflict: false }] },
    capability,
    verification,
    hosts: [{ host: "claude", files, verification }],
  };
  return {
    live: false,
    projectRoot: "/p",
    install,
    hosts: [{
      id: "claude", title: "Claude Code", location: "/h/.claude",
      wiring: { host: "claude", conflict: false },
      entry: { host: "claude", files, verification },
    }],
    capability,
    verification,
    registryProblems: new Map(),
    code: 0,
    nextSteps: [],
    verificationSteps: ["ans host repair claude"],
    report,
  };
}

test("renderStatusHuman：能力来源未知与已知来源都如实说", () => {
  const v = view([]);
  v.capability.provider = { configured: true };
  v.capability.model = { configured: true, source: "user" };
  const text = renderStatusHuman(v);
  assert.match(text, /模型 provider：已配置（来源未知）/);
  assert.match(text, /模型 model：已配置（user 层）/);
});

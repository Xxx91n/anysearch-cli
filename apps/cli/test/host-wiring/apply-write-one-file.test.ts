// writeOneFile 的失败分支与账本时序：用 HostWriteSeam 注入，不 spawn CLI。
// 每个场景只造一个临时文件和一份计划，断言四种结果与 onProgress 的调用点。

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeOneFile, type FileWriteInput } from "../../src/host-wiring/apply.js";
import type { HostFileDef, UnitDef } from "../../src/host-wiring/hosts.js";
import type { FilePlan, PlanMode, UnitActionKind } from "../../src/host-wiring/plan.js";
import type { JournalFileRecord } from "../../src/host-wiring/journal.js";

const ROOT = mkdtempSync(join(tmpdir(), "ans-write-one-"));
const PROJECT = join(ROOT, "project");
const HOME = join(ROOT, "home");
mkdirSync(PROJECT, { recursive: true });
mkdirSync(HOME, { recursive: true });
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function caseDir(): string {
  const dir = join(PROJECT, String(++seq));
  mkdirSync(dir, { recursive: true });
  return dir;
}

const CANDIDATE = { command: "ans-mcp", args: [], env: {} };

function jsonUnit(): UnitDef {
  return { type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: CANDIDATE };
}

function planFile(absPath: string, currentText: string | null, units: UnitDef[], action: UnitActionKind): FilePlan {
  const format = units.every((unit) => unit.type === "whole-file") ? "markdown" as const : "jsonc" as const;
  const file: HostFileDef = { scope: "project", relPath: ".mcp.json", format, units };
  return {
    file,
    absPath,
    exists: currentText !== null,
    currentText,
    units: units.map((unit) => ({ unit, action, note: `${unit.id} note` })),
  };
}

function run(file: FilePlan, mode: PlanMode, extra: Partial<FileWriteInput> = {}) {
  const out: string[] = [];
  const progress: number[] = [];
  const record: JournalFileRecord = { path: file.absPath, scope: file.file.scope, written: false, verified: false };
  const unitsAfter: Record<string, string> = {};
  const outcome = writeOneFile({
    file,
    mode,
    entryId: "op-test",
    projectRoot: PROJECT,
    home: HOME,
    record,
    unitsAfter,
    recordUnits: mode !== "remove",
    out: (text) => out.push(text),
    onProgress: () => progress.push(progress.length + 1),
    ...extra,
  });
  return { outcome, out, progress, record, unitsAfter };
}

test("writeOneFile 正常写：备份→写→验证，记录与进度各就位", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, "{}", "utf8");
  const result = run(planFile(absPath, "{}", [jsonUnit()], "replace"), "connect");
  assert.equal(result.outcome.kind, "written");
  assert.equal(result.outcome.kind === "written" && result.outcome.removed, false);
  assert.ok(readFileSync(absPath, "utf8").includes("anysearch"));
  assert.equal(result.record.written, true);
  assert.equal(result.record.verified, true);
  assert.ok(result.record.backup && existsSync(result.record.backup), "备份真的落盘");
  assert.equal(result.progress.length, 2, "备份后、写完验证后各一次");
  assert.ok(result.unitsAfter["mcp:anysearch"], "验证通过的单元入基线");
});

test("writeOneFile 新建文件：没有备份，成功后 exists 由调用方汇总", () => {
  const absPath = join(caseDir(), ".mcp.json");
  const result = run(planFile(absPath, null, [jsonUnit()], "add"), "connect");
  assert.equal(result.outcome.kind, "written");
  assert.equal(result.record.backup, undefined);
  assert.equal(result.record.written, true);
  assert.equal(result.progress.length, 1, "只调写完验证那一次");
});

test("writeOneFile 写前文件出现：停在 pre-write，保留现场、不建备份", () => {
  const absPath = join(caseDir(), ".mcp.json");
  const result = run(planFile(absPath, null, [jsonUnit()], "add"), "connect", {
    seam: { beforeWrite: () => writeFileSync(absPath, "{}", "utf8") },
  });
  assert.equal(result.outcome.kind, "stopped");
  assert.equal(result.outcome.kind === "stopped" && result.outcome.reason, "pre-write");
  assert.equal(result.outcome.kind === "stopped" && result.outcome.observedExists, true);
  assert.ok(result.out.join("").includes("写前发现文件出现了"));
  assert.equal(result.record.written, false);
  assert.equal(result.record.backup, undefined);
  assert.equal(result.progress.length, 0);
});

test("writeOneFile 写前内容变了：停在 pre-write，不覆盖", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, '{"a":1}', "utf8");
  const result = run(planFile(absPath, '{"a":1}', [jsonUnit()], "replace"), "connect", {
    seam: { beforeWrite: () => writeFileSync(absPath, '{"a":2}', "utf8") },
  });
  assert.equal(result.outcome.kind, "stopped");
  assert.ok(result.out.join("").includes("写前发现内容变了"));
  assert.equal(readFileSync(absPath, "utf8"), '{"a":2}');
  assert.equal(result.record.written, false);
});

test("writeOneFile 写前读不回来：停在 pre-write，报读失败", () => {
  const absPath = join(caseDir(), ".mcp.json");
  mkdirSync(absPath);
  const result = run(planFile(absPath, "old", [jsonUnit()], "replace"), "connect");
  assert.equal(result.outcome.kind, "stopped");
  assert.ok(result.out.join("").includes("写前重读失败"));
  assert.equal(result.record.written, false);
});

test("writeOneFile 写前文件没了：停在 pre-write，observedExists=false", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, "{}", "utf8");
  const result = run(planFile(absPath, "{}", [jsonUnit()], "replace"), "connect", {
    seam: { beforeWrite: () => unlinkSync(absPath) },
  });
  assert.equal(result.outcome.kind, "stopped");
  assert.equal(result.outcome.kind === "stopped" && result.outcome.observedExists, false);
  assert.ok(result.out.join("").includes("文件已经不在"));
});

test("writeOneFile rename 落地后才报错：算 stopped post-rename，按已写记账", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, "{}", "utf8");
  const result = run(planFile(absPath, "{}", [jsonUnit()], "replace"), "connect", {
    seam: {
      rename: {
        rename: (from, to) => {
          renameSync(from, to);
          throw new Error("boom after rename");
        },
      },
    },
  });
  assert.equal(result.outcome.kind, "stopped");
  assert.equal(result.outcome.kind === "stopped" && result.outcome.reason, "post-rename");
  assert.equal(result.outcome.kind === "stopped" && result.outcome.text !== undefined, true);
  assert.equal(result.record.written, true);
  assert.equal(result.record.verified, true);
  assert.ok(result.out.join("").includes("新内容已经写进文件了"));
});

test("writeOneFile 编辑失败：保留备份、不记已写", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, "{ broken", "utf8");
  const result = run(planFile(absPath, "{ broken", [jsonUnit()], "replace"), "connect");
  assert.equal(result.outcome.kind, "failed");
  assert.equal(result.record.written, false);
  assert.ok(result.record.backup && existsSync(result.record.backup), "备份已建");
  assert.equal(result.progress.length, 1, "备份后记一次 partial");
  assert.ok(result.out.join("").includes("编辑失败"));
});

test("writeOneFile 写盘失败：目标不动、备份仍在、不记已写", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, "{}", "utf8");
  const result = run(planFile(absPath, "{}", [jsonUnit()], "replace"), "connect", {
    seam: { writeFile: () => { throw new Error("ENOSPC: no space left on device"); } },
  });
  assert.equal(result.outcome.kind, "failed");
  assert.equal(readFileSync(absPath, "utf8"), "{}");
  assert.equal(result.record.written, false);
  assert.ok(result.record.backup && existsSync(result.record.backup));
  assert.equal(result.progress.length, 1);
  assert.ok(result.out.join("").includes("写盘失败"));
});

test("writeOneFile 整文件移除：删文件、验证通过、进度两次", () => {
  const dir = caseDir();
  const absPath = join(dir, "AGENTS.md");
  writeFileSync(absPath, "old rules\n", "utf8");
  const unit: UnitDef = { type: "whole-file", id: "doc:AGENTS.md", candidate: "new rules\n" };
  const result = run(planFile(absPath, "old rules\n", [unit], "remove"), "remove");
  assert.equal(result.outcome.kind, "written");
  assert.equal(result.outcome.kind === "written" && result.outcome.removed, true);
  assert.equal(existsSync(absPath), false);
  assert.equal(result.record.written, true);
  assert.equal(result.record.verified, true);
  assert.equal(result.progress.length, 2, "备份后、删除验证后各一次");
});

test("writeOneFile 没有要动的单元：返回 no-work", () => {
  const absPath = join(caseDir(), ".mcp.json");
  writeFileSync(absPath, "{}", "utf8");
  const result = run(planFile(absPath, "{}", [jsonUnit()], "unchanged"), "connect");
  assert.equal(result.outcome.kind, "no-work");
  assert.equal(result.progress.length, 0);
});

test("writeOneFile 整文件移除失败：父目录不可写，删不掉，保留备份、不记已写", { skip: process.platform === "win32" ? "Windows 的权限位拦不住 unlink" : false }, () => {
  const dir = caseDir();
  const absPath = join(dir, "AGENTS.md");
  writeFileSync(absPath, "old rules\n", "utf8");
  const unit: UnitDef = { type: "whole-file", id: "doc:AGENTS.md", candidate: "new rules" };
  try {
    const result = run(planFile(absPath, "old rules\n", [unit], "remove"), "remove", {
      seam: { beforeWrite: () => chmodSync(dir, 0o555) },
    });
    assert.equal(result.outcome.kind, "failed");
    assert.equal(result.record.written, false);
    assert.ok(result.record.backup && existsSync(result.record.backup), "备份已建");
    assert.equal(result.progress.length, 1, "备份后记一次 partial");
    assert.ok(result.out.join("").includes("删除失败"));
  } finally {
    chmodSync(dir, 0o755);
  }
});

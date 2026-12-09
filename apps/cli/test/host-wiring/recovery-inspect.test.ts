// inspectInterruption / interruptionFiles 的三分类与收尾判定：造 HostPlan +
// JournalEntry，journal 根也在临时目录里，不碰用户的账本。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeInterruptedRecord, inspectInterruption, interruptionFiles, interruptionReason,
} from "../../src/host-wiring/recovery.js";
import { appendEntry, readJournal, wiringRoot, type JournalEntry } from "../../src/host-wiring/journal.js";
import type { HostDef, HostFileDef, UnitDef } from "../../src/host-wiring/hosts.js";
import type { HostPlan, UnitActionKind } from "../../src/host-wiring/plan.js";

const ROOT = mkdtempSync(join(tmpdir(), "ans-recovery-"));
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function caseRoots(): { projectRoot: string; home: string } {
  const dir = join(ROOT, String(++seq));
  const projectRoot = join(dir, "project");
  const home = join(dir, "home");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { projectRoot, home };
}

const CANDIDATE = { command: "ans-mcp", args: [], env: {} };
const UNIT: UnitDef = { type: "json-key", id: "mcp:anysearch", path: ["mcpServers", "anysearch"], candidate: CANDIDATE };
const CANDIDATE_TEXT = JSON.stringify({ mcpServers: { anysearch: CANDIDATE } });

function planFor(
  absPath: string,
  currentText: string | null,
  action: UnitActionKind,
  projectRoot: string,
  home: string,
): HostPlan {
  const fileDef: HostFileDef = { scope: "project", relPath: ".mcp.json", format: "jsonc", units: [UNIT] };
  const host: HostDef = { id: "claude", title: "Claude Code", tier: "wired", todoAfterConnect: [], files: [fileDef] };
  return {
    host,
    projectRoot,
    home,
    files: [{
      file: fileDef,
      absPath,
      exists: currentText !== null,
      currentText,
      units: [{ unit: UNIT, action, note: "mcp:anysearch note" }],
    }],
  };
}

function pending(entries: JournalEntry["files"], op: "connect" | "remove" = "connect"): JournalEntry {
  return {
    id: "op-pending", ts: "2026-12-09T00:00:00.000Z", op, host: "claude",
    status: "partial", files: entries, units: {},
  };
}

test("interruptionFiles 把没写、写了没验证、文件不在分成三类", () => {
  const { projectRoot } = caseRoots();
  const missingPath = join(projectRoot, "missing.json");
  const unwrittenPath = join(projectRoot, "unwritten.json");
  const unverifiedPath = join(projectRoot, "unverified.json");
  writeFileSync(unwrittenPath, "{}", "utf8");
  writeFileSync(unverifiedPath, "{}", "utf8");
  const files = interruptionFiles(pending([
    { path: missingPath, scope: "project", written: true, verified: false },
    { path: unwrittenPath, scope: "project", written: false, verified: false },
    { path: unverifiedPath, scope: "project", written: true, verified: false },
  ]));
  assert.deepEqual(files.missing, [missingPath]);
  assert.deepEqual(files.unwritten, [unwrittenPath]);
  assert.deepEqual(files.unverified, [unverifiedPath]);
  assert.equal(interruptionReason("connect", files), `${missingPath} 文件不在了；${unwrittenPath} 没写；${unverifiedPath} 写了但没验证`);
});

test("interruptionFiles 对 remove 方向：文件整个不在算到位，不再报问题", () => {
  const { projectRoot } = caseRoots();
  const gonePath = join(projectRoot, "gone.json");
  const files = interruptionFiles(pending([
    { path: gonePath, scope: "project", written: false, verified: false },
  ], "remove"));
  assert.deepEqual(files, { missing: [], unwritten: [], unverified: [] });
  assert.equal(interruptionReason("remove", files), "该删的条目都已经不在了，只差收尾记录");
});

test("interruptionReason remove 方向说「没删」「没删干净」", () => {
  const stillThere = "/p/still.json";
  const partial = "/p/partial.json";
  const files = { missing: [], unwritten: [stillThere], unverified: [partial] };
  assert.equal(interruptionReason("remove", files), `${stillThere} 的条目没删；${partial} 的条目没删干净`);
});

test("inspectInterruption connect 对得上：整条和逐文件都算通过", () => {
  const { projectRoot, home } = caseRoots();
  const absPath = join(projectRoot, ".mcp.json");
  writeFileSync(absPath, CANDIDATE_TEXT, "utf8");
  const out: string[] = [];
  const result = inspectInterruption(
    planFor(absPath, CANDIDATE_TEXT, "add", projectRoot, home),
    pending([{ path: absPath, scope: "project", written: true, verified: true }]),
    (text) => out.push(text),
  );
  assert.equal(result.ok, true);
  assert.equal(result.byPath.get(absPath), true);
  assert.deepEqual(out, []);
});

test("inspectInterruption connect 对不上：报逐单元差异", () => {
  const { projectRoot, home } = caseRoots();
  const absPath = join(projectRoot, ".mcp.json");
  const wrong = JSON.stringify({ mcpServers: { anysearch: { command: "other" } } });
  writeFileSync(absPath, wrong, "utf8");
  const out: string[] = [];
  const result = inspectInterruption(
    planFor(absPath, wrong, "add", projectRoot, home),
    pending([{ path: absPath, scope: "project", written: true, verified: false }]),
    (text) => out.push(text),
  );
  assert.equal(result.ok, false);
  assert.equal(result.byPath.get(absPath), false);
  assert.ok(out.join("").includes("写后内容跟预期对不上"));
});

test("inspectInterruption 文件在但读不回来：报读失败，不当成没写", () => {
  const { projectRoot, home } = caseRoots();
  const absPath = join(projectRoot, ".mcp.json");
  mkdirSync(absPath);
  const out: string[] = [];
  const result = inspectInterruption(
    planFor(absPath, "old", "add", projectRoot, home),
    pending([{ path: absPath, scope: "project", written: true, verified: false }]),
    (text) => out.push(text),
  );
  assert.equal(result.ok, false);
  assert.ok(out.join("").includes("文件在，但读不回来"));
});

test("inspectInterruption remove 方向文件已经不在：算到位", () => {
  const { projectRoot, home } = caseRoots();
  const absPath = join(projectRoot, ".mcp.json");
  const result = inspectInterruption(
    planFor(absPath, null, "remove", projectRoot, home),
    pending([{ path: absPath, scope: "project", written: false, verified: false }], "remove"),
    () => {},
  );
  assert.equal(result.ok, true);
  assert.equal(result.byPath.get(absPath), true);
});

test("closeInterruptedRecord 验得过才补 done，并按当前事实重算基线", () => {
  const { projectRoot, home } = caseRoots();
  const absPath = join(projectRoot, ".mcp.json");
  writeFileSync(absPath, CANDIDATE_TEXT, "utf8");
  const plan = planFor(absPath, CANDIDATE_TEXT, "unchanged", projectRoot, home);
  const entry = pending([{ path: absPath, scope: "project", written: true, verified: true }]);
  appendEntry(wiringRoot("project", projectRoot, home), entry);
  const out: string[] = [];
  const closed = closeInterruptedRecord(plan, entry, projectRoot, home, (text) => out.push(text));
  assert.equal(closed, true);
  const { entries } = readJournal(wiringRoot("project", projectRoot, home));
  const last = entries.at(-1)!;
  assert.equal(last.status, "done");
  assert.equal(last.id, "op-pending");
  assert.ok(last.units?.["mcp:anysearch"], "unchanged 单元按当前事实入基线");
  assert.deepEqual(out, []);
});

test("closeInterruptedRecord 验不过就落 partial，不把没验证的记成完成", () => {
  const { projectRoot, home } = caseRoots();
  const absPath = join(projectRoot, ".mcp.json");
  const wrong = JSON.stringify({ mcpServers: { anysearch: { command: "other" } } });
  writeFileSync(absPath, wrong, "utf8");
  const plan = planFor(absPath, wrong, "add", projectRoot, home);
  const entry = pending([{ path: absPath, scope: "project", written: true, verified: false }]);
  appendEntry(wiringRoot("project", projectRoot, home), entry);
  const out: string[] = [];
  const closed = closeInterruptedRecord(plan, entry, projectRoot, home, (text) => out.push(text));
  assert.equal(closed, false);
  const { entries } = readJournal(wiringRoot("project", projectRoot, home));
  assert.equal(entries.at(-1)?.status, "partial");
  assert.ok(out.join("").includes("写后内容跟预期对不上"));
});

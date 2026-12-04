// 备份 prune（#818）：只删本工具 backups/<entryId>/ 里、收尾完成且没人引用的旧代；
// 最近 20 代、这次刚写完的、中断中的都不动，别的工具和用户自己放的东西一个不碰。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation } from "./run-without-probes.js";
import {
  BACKUP_KEEP_GENERATIONS, appendEntry, pruneBackups, wiringRoot,
  type EntryStatus, type JournalEntry,
} from "../../src/host-wiring/journal.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";

/** 造一代备份：backups/<id>/<文件>.bak。 */
function addBackup(root: string, id: string): string {
  const dir = join(root, "backups", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json.bak"), `before ${id}`, "utf8");
  return dir;
}

/** 造一条账本记录；backup 给了就记一个指向它的文件记录。 */
function addEntry(root: string, id: string, status: EntryStatus, ts: string, backup?: string): JournalEntry {
  const entry: JournalEntry = {
    id, ts, op: "connect", host: "claude", status,
    files: backup
      ? [{ path: join(root, "target.json"), scope: "project", backup, written: true, verified: status === "done" }]
      : [],
    units: {},
  };
  appendEntry(root, entry);
  return entry;
}

test("保留最近 20 代：更老的 done 备份删掉，窗口里的原样在", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const dirs: string[] = [];
  for (let i = 1; i <= 25; i++) {
    const id = `op-${String(i).padStart(2, "0")}`;
    // 递增的时间，保证「最近」有确定答案。
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    dirs.push(addBackup(root, id));
    addEntry(root, id, "done", ts, join(root, "backups", id, "config.json.bak"));
  }

  const result = pruneBackups(root, { currentEntryId: "op-25" });

  assert.equal(BACKUP_KEEP_GENERATIONS, 20);
  assert.equal(result.length, 5, "只删超出 20 代的 5 个");
  for (let i = 0; i < 5; i++) {
    assert.ok(!existsSync(dirs[i]!), `第 ${i + 1} 代被删：${dirs[i]}`);
  }
  for (let i = 5; i < 25; i++) {
    assert.ok(existsSync(dirs[i]!), `窗口里的第 ${i + 1} 代还在：${dirs[i]}`);
  }
});

test("这次刚写完的 entry 永不删，哪怕窗口是 0", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const older = addBackup(root, "op-older");
  const current = addBackup(root, "op-current");
  addEntry(root, "op-older", "done", "2026-01-01T00:00:01.000Z", join(root, "backups", "op-older", "config.json.bak"));
  addEntry(root, "op-current", "done", "2026-01-01T00:00:02.000Z", join(root, "backups", "op-current", "config.json.bak"));

  const result = pruneBackups(root, { keep: 0, currentEntryId: "op-current" });

  assert.deepEqual(result, [older]);
  assert.ok(existsSync(current), "当前 entry 的备份不动");
});

test("中断中的 entry 永不删，哪怕比窗口老", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const interrupted = addBackup(root, "op-interrupted");
  addBackup(root, "op-done-1");
  addBackup(root, "op-done-2");
  addEntry(root, "op-interrupted", "partial", "2025-12-01T00:00:00.000Z", join(root, "backups", "op-interrupted", "config.json.bak"));
  addEntry(root, "op-done-1", "done", "2026-01-01T00:00:01.000Z", join(root, "backups", "op-done-1", "config.json.bak"));
  addEntry(root, "op-done-2", "done", "2026-01-01T00:00:02.000Z", join(root, "backups", "op-done-2", "config.json.bak"));

  const result = pruneBackups(root, { keep: 1, currentEntryId: "op-done-2" });

  assert.equal(result.length, 1, "只删窗口外的 done 那一代");
  assert.ok(existsSync(interrupted), "中断 entry 的备份留着，repair 还要用");
});

test("被别的账本行引用的 entry 不删", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const referenced = addBackup(root, "op-referenced");
  addBackup(root, "op-newer");
  const oldBackup = join(root, "backups", "op-referenced", "config.json.bak");
  addEntry(root, "op-referenced", "done", "2026-01-01T00:00:01.000Z", oldBackup);
  addEntry(root, "op-newer", "done", "2026-01-01T00:00:02.000Z", join(root, "backups", "op-newer", "config.json.bak"));
  // 后一行还指着旧代里的文件：这就是「引用」，删了它那行就成死链。
  appendEntry(root, {
    id: "op-newer", ts: "2026-01-01T00:00:03.000Z", op: "repair", host: "claude", status: "done",
    files: [
      { path: join(root, "target.json"), scope: "project", backup: oldBackup, written: false, verified: true },
    ],
    units: {},
  });

  const result = pruneBackups(root, { keep: 1, currentEntryId: "op-newer" });

  assert.deepEqual(result, []);
  assert.ok(existsSync(referenced), "被引用的旧代留着");
});

test("不碰目录外的东西：别的工具、用户手放的文件、账本里没有的目录", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const old = addBackup(root, "op-old");
  addBackup(root, "op-new");
  addEntry(root, "op-old", "done", "2026-01-01T00:00:01.000Z", join(root, "backups", "op-old", "config.json.bak"));
  addEntry(root, "op-new", "done", "2026-01-01T00:00:02.000Z", join(root, "backups", "op-new", "config.json.bak"));
  // 同一个 backups/ 下：用户手放的目录、账本里没有的目录、散落的文件。
  const userDir = join(root, "backups", "my-own-copy");
  mkdirSync(userDir, { recursive: true });
  writeFileSync(join(userDir, "keep.txt"), "user data", "utf8");
  const unknownDir = join(root, "backups", "op-not-in-journal");
  mkdirSync(unknownDir, { recursive: true });
  const strayFile = join(root, "backups", "notes.txt");
  writeFileSync(strayFile, "stray", "utf8");
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "outside", "utf8");

  const result = pruneBackups(root, { keep: 1, currentEntryId: "op-new" });

  assert.deepEqual(result, [old]);
  assert.ok(existsSync(userDir), "用户手放的备份目录不碰");
  assert.ok(existsSync(unknownDir), "账本里没有对应 entry 的目录不猜");
  assert.ok(existsSync(strayFile), "散落的文件不碰");
  assert.ok(existsSync(outside), "backups/ 外面的东西不碰");
  assert.ok(existsSync(join(root, "journal.jsonl")), "账本本身不动");
});

test("接一次线就顺手清老代：最近 20 代和这次的备份都在，成功文案不变", async () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  // 先造 21 代旧备份：接完这次就是 22 代，超出 20 代的两个最老的应该被收走。
  for (let i = 1; i <= 21; i++) {
    const id = `op-old-${String(i).padStart(2, "0")}`;
    addBackup(root, id);
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    // 目标路径跟 claude 的计划不重合，不参与基线和中断判定。
    addEntry(root, id, "done", ts, join(root, "backups", id, "config.json.bak"));
  }
  writeProjectFile(f.projectRoot, "mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);

  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });

  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.ok(!existsSync(join(root, "backups", "op-old-01")), "最老的一代被清");
  assert.ok(!existsSync(join(root, "backups", "op-old-02")), "第二老的一代被清");
  assert.ok(existsSync(join(root, "backups", "op-old-03")), "窗口里的留着");
  const last = JSON.parse(
    readFileSync(join(root, "journal.jsonl"), "utf8").trimEnd().split("\n").pop()!,
  ) as JournalEntry;
  assert.equal(last.status, "done");
  const backups = last.files.map((file) => file.backup).filter((path): path is string => Boolean(path));
  assert.ok(backups.length > 0, "这次写了文件，就该有备份");
  for (const path of backups) assert.ok(existsSync(path), `这次的备份还在：${path}`);
  assert.ok(f.lines.join("\n").includes(`备份在 host-wiring\\backups\\${last.id}\\ 下。`), "成功文案不变");
});

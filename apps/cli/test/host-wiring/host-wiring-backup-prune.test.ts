// 备份 prune（#818）：只删本工具 backups/<entryId>/ 里、收尾完成且没人引用的旧代；
// 最近 20 代、这次刚写完的、中断中的都不动，别的工具和用户自己放的东西一个不碰。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostOperation } from "./run-without-probes.js";
import {
  BACKUP_KEEP_GENERATIONS, appendEntry, pruneBackups, wiringRoot,
  type EntryStatus, type JournalEntry, type JournalFileRecord,
} from "../../src/host-wiring/journal.js";
import { fixture, writeProjectFile, MCP_JSON_WITH_COMMENT, SETTINGS_WITH_FOREIGN_HOOK } from "./materials.js";

/** 第 n 秒的时间戳，保证「谁更新」有确定答案。 */
function tsAt(seconds: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
}

/** 断言这些代已经不在盘上。 */
function assertGone(dirs: readonly string[]): void {
  for (const dir of dirs) assert.ok(!existsSync(dir), `应该被清：${dir}`);
}

/** 在 dir 里落一份备份文件。 */
function writeBackup(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json.bak"), text, "utf8");
}

/** 在账本里记一代；备份路径由调用方给，好模拟搬家前的旧根和别的 scope。 */
function recordGeneration(
  root: string,
  id: string,
  seconds: number,
  backupPath: string,
  opts: {
    status?: EntryStatus;
    targetPath?: string;
    scope?: "project" | "user";
    extraFiles?: JournalFileRecord[];
  } = {},
): void {
  const status = opts.status ?? "done";
  appendEntry(root, {
    id, ts: tsAt(seconds), op: "connect", host: "claude", status,
    files: [
      {
        path: opts.targetPath ?? join(root, "target.json"), scope: opts.scope ?? "project",
        backup: backupPath, written: true, verified: status === "done",
      },
      ...(opts.extraFiles ?? []),
    ],
    units: {},
  });
}

/** 造一代真备份：本根 backups/<id>/ 里落个文件，再按默认路径记账。 */
function addGeneration(root: string, id: string, seconds: number, status: EntryStatus = "done"): string {
  const dir = join(root, "backups", id);
  writeBackup(dir, `before ${id}`);
  recordGeneration(root, id, seconds, join(dir, "config.json.bak"), { status });
  return dir;
}

/** BACKUP_KEEP_GENERATIONS + extra 代，时间从旧到新。 */
function generations(root: string, extra: number, statusOf?: (index: number) => EntryStatus) {
  const count = BACKUP_KEEP_GENERATIONS + extra;
  const ids = Array.from({ length: count }, (_, i) => `op-${String(i + 1).padStart(2, "0")}`);
  const dirs = ids.map((id, i) => addGeneration(root, id, i, statusOf?.(i) ?? "done"));
  return { ids, dirs };
}

test("保留最近 20 代：更老的 done 备份删掉，窗口里的原样在", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids, dirs } = generations(root, 5);

  pruneBackups(root, ids[ids.length - 1]!);

  assert.equal(BACKUP_KEEP_GENERATIONS, 20, "规格钉死最近 20 代");
  assertGone(dirs.slice(0, 5));
  for (let i = 5; i < dirs.length; i++) assert.ok(existsSync(dirs[i]!), `窗口里的还在：${dirs[i]}`);
});

test("别的 scope 的记录不占本根的代数，真备份不会被挤掉", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids, dirs } = generations(root, 0); // 本根正好 20 代真备份
  // 同一条 entry 会写进所有 scope 的账本：这 5 条 done 的备份都在另一个根里。
  const otherRoot = wiringRoot("user", f.projectRoot, f.home);
  for (let i = 0; i < 5; i++) {
    const id = `op-other-${i}`;
    const dir = join(otherRoot, "backups", id);
    writeBackup(dir, "other scope");
    recordGeneration(root, id, 100 + i, join(dir, "config.json.bak"), {
      scope: "user", targetPath: join(otherRoot, "config.toml"),
    });
  }

  pruneBackups(root, ids[ids.length - 1]!);

  for (const dir of dirs) assert.ok(existsSync(dir), `本根的 20 代真备份都还在窗口里：${dir}`);
});

test("项目搬过家：旧账本里的旧根路径照样算代数，不会一轮删光", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  // 搬家前的根：账本里的备份路径还长这样，跟现在这个根对不上。
  const oldRoot = join(f.projectRoot, "old-location", ".ans", "host-wiring");
  const count = BACKUP_KEEP_GENERATIONS + 1;
  const ids = Array.from({ length: count }, (_, i) => `op-old-${String(i + 1).padStart(2, "0")}`);
  const dirs = ids.map((id, i) => {
    const dir = join(root, "backups", id);
    writeBackup(dir, `before ${id}`);
    recordGeneration(root, id, i, join(oldRoot, "backups", id, "config.json.bak"), {
      targetPath: join(oldRoot, "target.json"),
    });
    return dir;
  });
  const current = addGeneration(root, "op-current", 100);

  pruneBackups(root, "op-current");

  // 22 代只删最老 2 个；按绝对根前缀归代会把 21 个旧代全判成别人的。
  assertGone(dirs.slice(0, 2));
  for (let i = 2; i < dirs.length; i++) assert.ok(existsSync(dirs[i]!), `窗口里的还在：${dirs[i]}`);
  assert.ok(existsSync(current), "这次的备份还在");
});

test("这次刚写完的 entry 永不删，哪怕时间戳比窗口老", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids, dirs } = generations(root, 5);

  // 当前这代按时间算是全场最老：窗口照样把它单独留下。
  pruneBackups(root, ids[0]);

  assertGone(dirs.slice(1, 5));
  assert.ok(existsSync(dirs[0]!), "当前 entry 的备份留着——成功文案还指着它");
});

test("中断中的 entry 永不删，哪怕比窗口老", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids, dirs } = generations(root, 5, (i) => (i === 0 ? "partial" : "done"));

  pruneBackups(root, ids[ids.length - 1]!);

  assertGone(dirs.slice(1, 5));
  assert.ok(existsSync(dirs[0]!), "中断 entry 的备份留着，repair 还要用");
});

test("被别的账本行引用的 entry 不删", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids, dirs } = generations(root, 5);
  // 最新一行既有自己的备份，还指着第二老那代里的文件：后者就是「引用」，删了那行就成死链。
  recordGeneration(root, ids[ids.length - 1]!, ids.length + 1, join(dirs[ids.length - 1]!, "config.json.bak"), {
    extraFiles: [{
      path: join(root, "target.json"), scope: "project",
      backup: join(dirs[1]!, "config.json.bak"), written: false, verified: true,
    }],
  });

  pruneBackups(root, ids[ids.length - 1]!);

  assertGone([dirs[0]!, dirs[2]!, dirs[3]!, dirs[4]!]);
  assert.ok(existsSync(dirs[1]!), "被引用的旧代留着");
});

test("backups/ 里的目录链接不跟：删的是链接，不碰它指向的用户目录", (t) => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids } = generations(root, 2); // 22 代真备份，窗口 20
  // 用户自己的目录，被一个名字像备份代的链接指过来。
  const userDir = join(f.projectRoot, "user-data");
  mkdirSync(userDir, { recursive: true });
  writeFileSync(join(userDir, "keep.txt"), "user data", "utf8");
  const link = join(root, "backups", "op-link");
  try {
    symlinkSync(userDir, link, process.platform === "win32" ? "junction" : "dir");
  } catch (e) {
    t.skip(`这个平台建不了目录链接：${(e as Error).message}`);
    return;
  }
  // 时间最老：如果代码把链接当目录、又跟着它走，它就在删除名单里。
  recordGeneration(root, "op-link", -1, join(link, "config.json.bak"));

  pruneBackups(root, ids[ids.length - 1]!);

  assert.ok(existsSync(join(userDir, "keep.txt")), "链接指向的用户目录原样在");
  assert.ok(existsSync(link), "链接本身不是真目录，不进删除名单");
});

test("不碰目录外的东西：别的工具、用户手放的文件、账本里没有的目录", () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  const { ids, dirs } = generations(root, 2);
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

  pruneBackups(root, ids[ids.length - 1]!);

  assertGone(dirs.slice(0, 2));
  assert.ok(existsSync(userDir), "用户手放的备份目录不碰");
  assert.ok(existsSync(unknownDir), "账本里没有对应 entry 的目录不猜");
  assert.ok(existsSync(strayFile), "散落的文件不碰");
  assert.ok(existsSync(outside), "backups/ 外面的东西不碰");
  assert.ok(existsSync(join(root, "journal.jsonl")), "账本本身不动");
});

test("repair 收尾补 done 也清老代：窗口外的清掉，这次收尾的那代留着", async () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);
  const connected = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });
  assert.equal(connected.code, 0, f.lines.join("\n"));
  const done = JSON.parse(
    readFileSync(join(root, "journal.jsonl"), "utf8").trimEnd().split("\n").pop()!,
  ) as JournalEntry;

  // 20 代旧备份占满窗口，再补一条「写了文件但没收尾」的中断记录。
  const { dirs } = generations(root, 0);
  const interruptedDir = join(root, "backups", "op-interrupted-close");
  writeBackup(interruptedDir, "before interrupted");
  appendEntry(root, {
    ...done,
    id: "op-interrupted-close",
    ts: tsAt(-10),
    status: "partial",
    files: done.files.map((file) => ({
      ...file, backup: join(interruptedDir, "config.json.bak"), verified: false,
    })),
  });

  const repaired = await runHostOperation("repair", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });

  assert.equal(repaired.code, 0, f.lines.join("\n"));
  assert.ok(f.lines.join("\n").includes("日志收尾完成"), "走的是收尾分支");
  // 22 代留最近 20：最老两代走人，这次收尾的那代留着。
  assertGone(dirs.slice(0, 2));
  for (let i = 2; i < dirs.length; i++) assert.ok(existsSync(dirs[i]!), `窗口里的还在：${dirs[i]}`);
  assert.ok(existsSync(interruptedDir), "这次收尾的备份留着");
  const last = JSON.parse(
    readFileSync(join(root, "journal.jsonl"), "utf8").trimEnd().split("\n").pop()!,
  ) as JournalEntry;
  assert.equal(last.id, "op-interrupted-close");
  assert.equal(last.status, "done");
});

test("接一次线就顺手清老代：最近 20 代和这次的备份都在，成功文案不变", async () => {
  const f = fixture();
  const root = wiringRoot("project", f.projectRoot, f.home);
  // 先造 21 代旧备份：接完这次就是 22 代，超出 20 代的两个最老的应该被收走。
  const { dirs } = generations(root, 1);
  writeProjectFile(f.projectRoot, ".mcp.json", MCP_JSON_WITH_COMMENT);
  writeProjectFile(f.projectRoot, ".claude/settings.json", SETTINGS_WITH_FOREIGN_HOOK);

  const result = await runHostOperation("connect", "claude", {
    stdout: f.out, projectRoot: f.projectRoot, home: f.home,
  });

  assert.equal(result.code, 0, f.lines.join("\n"));
  assert.ok(!existsSync(dirs[0]!), "最老的一代被清");
  assert.ok(!existsSync(dirs[1]!), "第二老的一代被清");
  assert.ok(existsSync(dirs[2]!), "窗口里的留着");
  const last = JSON.parse(
    readFileSync(join(root, "journal.jsonl"), "utf8").trimEnd().split("\n").pop()!,
  ) as JournalEntry;
  assert.equal(last.status, "done");
  const backups = last.files.map((file) => file.backup).filter((path): path is string => Boolean(path));
  assert.ok(backups.length > 0, "这次写了文件，就该有备份");
  for (const path of backups) assert.ok(existsSync(path), `这次的备份还在：${path}`);
  assert.ok(f.lines.join("\n").includes(`备份在 host-wiring\\backups\\${last.id}\\ 下。`), "成功文案不变");
});
